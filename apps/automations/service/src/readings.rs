//! Trusted release adapter for one domain's registered device readings.
//! Host admission precedes this operation. The release checks destination
//! access and visibility of historical references separately.

use std::sync::Arc;

use prism3d_contracts::{
    automations_v1::{Error, Problem, Status},
    host::{
        automation_access_v1::{AdminHold, RunHold},
        devices_v1::{
            BindingKey, DeviceError,
            recovery::{Administration, Bindings, Caller, Grant},
        },
        identity_v1::IdentityError,
    },
    observations::capture_v1::recovery::{Access, Error as CaptureError, Recovery},
    snapshots_v1::History,
};
use tokio::sync::RwLock;
use uuid::Uuid;

use crate::{
    input::replay_problem,
    ports::{Input, Measurements},
};

/// One release registration. Do not expose this handle to an editor.
pub struct Readings {
    bindings: Bindings,
    grant: Grant,
    detector: Arc<dyn Recovery>,
    edits: Arc<RwLock<()>>,
    history: History,
}

/// Current interactive profile, valid only inside the release's `Admin`
/// while Automations retains its corresponding Host hold.
pub struct ReadingAdmin {
    readings: Arc<Readings>,
    authority: Administration,
}

impl Readings {
    /// Supply independently verified Observations history and the actual
    /// domain edit gate. Its writers must cover all visibility, binding,
    /// source generation and resource changes through commit or rollback.
    /// Omit the adapter if the deployment cannot establish that exclusion.
    #[must_use]
    pub fn new(
        bindings: Bindings,
        grant: Grant,
        detector: Arc<dyn Recovery>,
        edits: Arc<RwLock<()>>,
        history: History,
    ) -> Self {
        Self {
            bindings,
            grant,
            detector,
            edits,
            history,
        }
    }

    /// Bind an interactive operation to the currently admitted administrator.
    #[must_use]
    pub fn admin(self: &Arc<Self>, hold: &AdminHold) -> ReadingAdmin {
        ReadingAdmin {
            readings: self.clone(),
            authority: self.grant.admin(hold),
        }
    }

    /// Authorize only the exact revision covered by the background grant.
    /// # Errors
    /// Refuses lost authority, mismatched inputs or unverifiable coverage.
    pub async fn execution(&self, hold: &RunHold) -> Result<Input, Error> {
        let status = hold.status();
        let key = BindingKey::reading(status.rule.trigger).ok_or(Error::Invalid)?;
        self.input(Caller::Background(&self.grant, hold), status, key)
            .await
            .map(Input::Measurements)
    }

    /// Fence the independent assignment under the original background grant.
    /// # Errors
    /// Refuse absent, unauthorized or interrupted inputs.
    pub async fn condition(&self, hold: &RunHold) -> Result<Box<Measurements>, Error> {
        let status = hold.status();
        let key = BindingKey::condition(status.rule.condition.ok_or(Error::Invalid)?);
        self.input(Caller::Background(&self.grant, hold), status, key)
            .await
    }

    async fn input(
        &self,
        caller: Caller<'_>,
        status: Status,
        key: BindingKey,
    ) -> Result<Box<Measurements>, Error> {
        let access = match caller {
            Caller::Interactive(_) => Access::Interactive,
            Caller::Background(..) => Access::Background,
        };
        let requirement = status
            .rule
            .required_capture(status.id)
            .ok_or(Error::Invalid)?;
        // An edit may itself need Host; never queue under an Admin hold.
        let binding = self
            .edits
            .clone()
            .try_read_owned()
            .or(Err(Problem::Unavailable))?;
        let assignment = self.bindings.resolve(caller, key).await.map_err(refusal)?;
        let issue = || {
            assignment
                .recovery()
                .map_err(|cause| replay_problem(cause.into()))
        };
        let held = self
            .detector
            .hold(&issue()?, requirement, access)
            .await
            .map_err(capture_problem)?;
        let installation = Uuid::from(self.history.installation);
        let timeline = Uuid::from(self.history.timeline);
        if installation.is_nil()
            || timeline.is_nil()
            || held.tail.scope != assignment.scope()
            || held.tail.history != installation.into()
            || held.tail.timeline != timeline.into()
        {
            return Err(Problem::Gap.into());
        }
        Ok(Box::new(Measurements {
            binding,
            window: held.window,
            policy: held.policy,
            tail: held.tail,
            reader: held.reader,
            grant: issue()?,
        }))
    }
}

impl ReadingAdmin {
    /// Resolve a save or preview under the interactive grant, not the enabler.
    /// # Errors
    /// Refuses inaccessible assignments and unavailable detector input.
    pub async fn input(&self, status: Status) -> Result<Input, Error> {
        let key = BindingKey::reading(status.rule.trigger).ok_or(Error::Invalid)?;
        self.readings
            .input(Caller::Interactive(&self.authority), status, key)
            .await
            .map(Input::Measurements)
    }

    /// Fence the condition under the current administrator's permission.
    /// # Errors
    /// Refuse absent, unauthorized or interrupted inputs.
    pub async fn condition(&self, status: Status) -> Result<Box<Measurements>, Error> {
        let key = BindingKey::condition(status.rule.condition.ok_or(Error::Invalid)?);
        self.readings
            .input(Caller::Interactive(&self.authority), status, key)
            .await
    }
}

pub(crate) fn capture_problem(error: CaptureError) -> Problem {
    match error {
        CaptureError::Disabled => Problem::CaptureDisabled,
        CaptureError::Insufficient => Problem::Insufficient,
        CaptureError::Replay(cause) => replay_problem(cause),
    }
}

fn refusal(cause: DeviceError) -> Error {
    match cause {
        DeviceError::Forbidden
        | DeviceError::Identity(IdentityError::Forbidden | IdentityError::NotAdmitted) => {
            Error::Forbidden
        }
        DeviceError::BindingChanged
        | DeviceError::SourceChanged
        | DeviceError::Unsupported
        | DeviceError::Ambiguous => Problem::Missing.into(),
        DeviceError::Identity(IdentityError::Unavailable)
        | DeviceError::Unavailable
        | DeviceError::InvalidReading
        | DeviceError::NotFresh
        | DeviceError::Submission(_) => Problem::Unavailable.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loss_of_permission_is_not_a_retryable_owner_outage() {
        assert_eq!(refusal(DeviceError::Forbidden), Error::Forbidden);
        assert_eq!(
            refusal(DeviceError::Identity(IdentityError::NotAdmitted)),
            Error::Forbidden
        );
        assert_eq!(
            refusal(DeviceError::Unavailable),
            Problem::Unavailable.into()
        );
        assert_eq!(
            refusal(DeviceError::Identity(IdentityError::Unavailable)),
            Problem::Unavailable.into()
        );
        assert_eq!(refusal(DeviceError::Ambiguous), Problem::Missing.into());
    }
}
