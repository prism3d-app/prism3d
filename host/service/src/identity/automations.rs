//! The interactive hold verifies a login. The execution hold verifies the
//! original profile grant and deliberately has no session or credential.

use std::time::Duration;

use prism3d_contracts::{
    automations_v1::{Error, Operation, Problem, Status},
    host::{
        automation_access_v1::{
            AdminHold, Authority, Grant, GrantRevision, Permissions, Profile, RunHold, Verifier,
        },
        identity_v1::Caller,
    },
    snapshots_v1::History,
};
use std::sync::Arc;
use tokio::{sync::Mutex, time::timeout};
use uuid::Uuid;

use super::{LocalIdentity, permissions};
use crate::{
    SettingsKey,
    notifications::automation::{self, InteractiveFence},
};

// The worker also bounds the entire preparation, including resource checks.
const WAIT: Duration = Duration::from_secs(5);
// Allow for bounded preparation and the separate owner database commit.
const MARGIN: Duration = Duration::from_secs(60);

// A session that expires exactly at the deadline cannot cover the commit.
fn require_margin(expires: u64, now: chrono::DateTime<chrono::Utc>) -> Result<(), Error> {
    let through = u64::try_from((now + MARGIN).timestamp()).or(Err(Problem::Unavailable))?;
    if expires <= through {
        return Err(Error::Forbidden);
    }
    Ok(())
}

/// Local sign-in only. Never substitute cached Supervisor membership for
/// an independently revocable Host grant.
pub struct LocalAutomationPermissions {
    identity: LocalIdentity,
    verifier: Verifier,
    history: History,
    namespace: Uuid,
}

impl LocalAutomationPermissions {
    /// Bind the Automations audience under independently verified Host
    /// history. Rotate the timeline before use after divergent restore.
    /// # Errors
    /// Missing installation or timeline evidence cannot authorize replay.
    pub fn new(
        identity: LocalIdentity,
        verifier: Verifier,
        history: History,
    ) -> Result<Self, Error> {
        let installation = Uuid::from(history.installation);
        let timeline = Uuid::from(history.timeline);
        if installation.is_nil() || timeline.is_nil() {
            return Err(Problem::Gap.into());
        }
        Ok(Self {
            identity,
            verifier,
            history,
            namespace: Uuid::new_v5(&installation, timeline.as_bytes()),
        })
    }

    /// Give this audience a text-only destination port and a separate
    /// read-only receipt port. Both use this exact local Host.
    #[must_use]
    pub fn notifications(
        &self,
        key: Option<Arc<SettingsKey>>,
        lineage: Arc<dyn automation::Lineage>,
    ) -> (automation::Delivery, automation::Receipts) {
        automation::bind(
            &self.identity.inner.host,
            &self.verifier,
            self.history,
            lineage,
            key,
        )
    }

    fn revision(&self, profile: Profile, version: i64) -> GrantRevision {
        let person = Uuid::new_v5(&self.namespace, profile.0.as_bytes());
        GrantRevision(Uuid::new_v5(&person, &version.to_be_bytes()))
    }

    async fn interactive(&self, caller: &Caller) -> Result<AdminHold, Error> {
        let Ok(session) = self.identity.session(caller) else {
            return Err(Error::Forbidden);
        };
        let mut tx = self
            .identity
            .inner
            .host
            .pool
            .begin_fence()
            .await
            .map_err(unavailable)?;
        permissions::hold_grant(&mut tx, session, permissions::Action::Administer)
            .await
            .map_err(unavailable)?
            .ok_or(Error::Forbidden)?;
        require_margin(session.exp, chrono::Utc::now())?;
        let profile = Profile(session.profile_id);
        let guard: InteractiveFence = Arc::new(Mutex::new(tx));
        Ok(self.verifier.attest_admin(AdminHold::from_guard(
            profile,
            self.revision(profile, session.version),
            guard,
        )))
    }
}

impl Permissions for LocalAutomationPermissions {
    fn administer<'a>(&'a self, grant: &'a Grant, caller: &'a Caller) -> Operation<'a, AdminHold> {
        Box::pin(async move {
            self.verifier.authorize(grant)?;
            timeout(WAIT, self.interactive(caller))
                .await
                .or(Err(Problem::Unavailable))?
        })
    }

    fn background<'a>(
        &'a self,
        grant: &'a Grant,
        status: Status,
        saved: Authority,
    ) -> Operation<'a, RunHold> {
        Box::pin(async move {
            self.verifier.authorize(grant)?;
            let check =
                permissions::hold_background_admin(&self.identity.inner.host, saved.profile.0);
            let held = timeout(WAIT, check)
                .await
                .or(Err(Problem::Unavailable))?
                .map_err(unavailable)?
                .ok_or(Error::Forbidden)?;
            RunHold::verify(
                status,
                saved,
                self.revision(saved.profile, held.version),
                held,
            )
            .map(|hold| self.verifier.attest_run(hold))
        })
    }
}

fn unavailable(error: sqlx::Error) -> Error {
    tracing::warn!(code = ?error.as_database_error().and_then(sqlx::error::DatabaseError::code), "cannot verify automation grant");
    Problem::Unavailable.into()
}

#[test]
fn the_session_must_outlive_the_entire_rule_edit_margin() {
    let now = chrono::DateTime::UNIX_EPOCH;
    assert_eq!(require_margin(30, now), Err(Error::Forbidden));
    assert_eq!(require_margin(60, now), Err(Error::Forbidden));
    assert_eq!(require_margin(61, now), Ok(()));
}
