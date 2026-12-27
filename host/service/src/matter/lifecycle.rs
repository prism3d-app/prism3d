//! Pairing changes a fabric. Enrollment separately authorizes the Host to
//! listen. Local revocation never waits for an unreachable accessory.

use std::{sync::Arc, time::Duration};

use prism3d_contracts::host::{
    devices_v1::{Authority, PermissionHold},
    identity_v1::{Action, Caller},
    source_bindings_v1::{SourceBindingChecks, SourceChange, SourceChangeError},
};
use serde_json::{Value, json};
use tokio::{
    sync::{Mutex, OwnedRwLockWriteGuard},
    time::timeout,
};
use uuid::Uuid;

use super::{
    Access, Active, DEADLINE, DeviceError, Enrollment, Matter, Pairing, Registration,
    SourceVersion,
    enrollment::Node,
    subscription::{Live, Worker},
};

// Limit the search and leave room for attestation and CASE within Host's
// one-minute session margin. The server may continue after client timeout.
const SEARCH_SECONDS: u32 = 15;
const COMMISSION: Duration = Duration::from_secs(40);

/// Mutation failures distinguish a preflight refusal from a possible change.
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum ChangeError {
    #[error(transparent)]
    Refused(#[from] DeviceError),
    #[error(transparent)]
    Bindings(#[from] SourceChangeError),
    #[error("check controller membership before any new attempt")]
    Uncertain,
}

/// Exclusive retirement reservation. Keep it through the durable Host
/// transaction. Drop on rollback; after commit call `revoke` without yielding.
#[must_use]
pub struct Retirement {
    _permission: PermissionHold,
    active: OwnedRwLockWriteGuard<Option<Active>>,
}

impl Retirement {
    /// Invalidate the registration before releasing the source fence.
    pub fn revoke(mut self) {
        *self.active = None;
    }
}

impl Matter {
    async fn writer(
        &self,
        expected: Option<SourceVersion>,
    ) -> Result<OwnedRwLockWriteGuard<Option<Active>>, DeviceError> {
        let guard = timeout(DEADLINE, self.active.clone().write_owned())
            .await
            .or(Err(DeviceError::Unavailable))?;
        if guard.as_ref().map(|a| a.registration.version) != expected {
            return Err(DeviceError::SourceChanged);
        }
        Ok(guard)
    }

    /// Submit a one-use manual code for on-network commissioning. Persist
    /// the receipt, not the code. This never activates a device.
    ///
    /// # Errors
    /// Refuses non-Admins, unsafe targets and malformed codes. Reconcile
    /// any uncertain outcome with the controller; never retry automatically.
    pub async fn commission(
        &self,
        authority: &dyn Authority,
        caller: &Caller,
        code: &str,
    ) -> Result<Pairing, ChangeError> {
        let permission = authority.hold(caller, Action::Administer).await?;
        if !matches!(code.len(), 11 | 21) || !code.bytes().all(|b| b.is_ascii_digit()) {
            return Err(DeviceError::Forbidden.into());
        }
        let guard = self.writer(None).await?;
        let mut session = self.controller.open().await?;
        let args = json!({"code":code,"network_only":true,"discovery_timeout_s":SEARCH_SECONDS});
        let fabric = self.controller.fabric;
        tokio::spawn(async move {
            let _fences = (guard, permission);
            let result = session
                .request("commission_with_code", args, COMMISSION)
                .await?;
            Node::parse(result)?.receipt(fabric)
        })
        .await
        .or(Err(ChangeError::Uncertain))?
        .or(Err(ChangeError::Uncertain))
    }

    /// Review one endpoint after the controller's first subscription. Host
    /// saves the exact selection and opaque registration under its writer fence.
    ///
    /// # Errors
    /// Rejects a changed, unidentified, ambiguous or unsupported device.
    pub async fn review(
        &self,
        authority: &dyn Authority,
        caller: &Caller,
        pairing: Pairing,
        endpoint: u16,
        access: Access,
    ) -> Result<Enrollment, DeviceError> {
        drop(authority.hold(caller, Action::Administer).await?);
        pairing.check(self.controller.fabric)?;
        let mut session = self.controller.open().await?;
        let attributes = session.read(&pairing).await?;
        let _permission = authority.hold(caller, Action::Administer).await?;
        Enrollment::review(pairing, endpoint, access, &attributes)
    }

    /// Install a trusted, persisted Host decision on startup or after an
    /// Admin edit. Never accept a serialized enrollment from a client.
    ///
    /// # Errors
    /// Refuses stale revisions, unsafe restored IDs and any changes besides
    /// revision rotation. Retire the old registration before replacement.
    pub async fn configure(
        &self,
        expected: Option<SourceVersion>,
        next: Registration,
        enrollment: Enrollment,
    ) -> Result<(), DeviceError> {
        enrollment.check(self.controller.fabric)?;
        let ids = [
            Uuid::from(next.version.source),
            next.version.revision.into(),
            next.generation.into(),
            next.device.into(),
            next.channel.into(),
        ];
        if ids.iter().any(Uuid::is_nil) {
            return Err(DeviceError::Unsupported);
        }
        let mut guard = self.writer(expected).await?;
        let _registry = if let Some(old) = guard.as_ref() {
            // A revision rotation must never clear a known identity conflict.
            // The exclusive writer has already drained every source hold.
            let mut rotated = old.registration;
            rotated.version.revision = next.version.revision;
            if old.registration.version.revision == next.version.revision
                || rotated != next
                || *old.enrollment != enrollment
            {
                return Err(DeviceError::SourceChanged);
            }
            Some(old.snapshot().await?)
        } else {
            None
        };
        let cutoff = expected.map(|_| self.clock.now());
        let live = Arc::new(Mutex::new(Live::new(cutoff)));
        let enrollment = Arc::new(enrollment);
        let worker = Worker {
            controller: self.controller.clone(),
            enrollment: enrollment.clone(),
            ids: next,
            live: live.clone(),
            clock: self.clock.clone(),
        };
        *guard = Some(Active {
            registration: next,
            enrollment,
            live,
            worker: tokio::spawn(worker.run()),
        });
        Ok(())
    }

    /// Before removal or replacement, exclude edits and verify both owners
    /// under the same fence as binding commits. Never contact a device.
    ///
    /// # Errors
    /// Refuses missing Admin authority, stale versions, outstanding bindings
    /// and unavailable binding owners.
    pub async fn retire(
        &self,
        authority: &dyn Authority,
        caller: &Caller,
        expected: SourceVersion,
        checks: SourceBindingChecks<'_>,
    ) -> Result<Retirement, ChangeError> {
        let permission = authority.hold(caller, Action::Administer).await?;
        let active = self.writer(Some(expected)).await?;
        timeout(
            DEADLINE,
            checks.check(expected.source, SourceChange::Remove),
        )
        .await
        .or(Err(DeviceError::Unavailable))??;
        Ok(Retirement {
            _permission: permission,
            active,
        })
    }

    /// After revocation and reverse binding checks, ask the controller to
    /// forget this node. Success does not prove accessory-side fabric erasure.
    ///
    /// # Errors
    /// Refuses unverifiable ownership. After dispatch, lost replies require
    /// manual reconciliation. No failure reactivates a registration.
    pub async fn remove(
        &self,
        authority: &dyn Authority,
        caller: &Caller,
        record: &Enrollment,
    ) -> Result<(), ChangeError> {
        let permission = authority.hold(caller, Action::Administer).await?;
        let guard = self.writer(None).await?;
        record.check(self.controller.fabric)?;
        let mut session = self.controller.open().await?;
        record.verify(&session.read(&record.pairing).await?)?;
        let args = json!({"node_id":record.pairing.node_id});
        let result = tokio::spawn(async move {
            let _fences = (guard, permission);
            session.request("remove_node", args, DEADLINE).await
        })
        .await;
        match result {
            Ok(Ok(Value::Null)) => Ok(()),
            _ => Err(ChangeError::Uncertain),
        }
    }
}
