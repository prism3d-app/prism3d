//! A local Host verifies the caller and the Home Assistant source in one
//! transaction. SQLite cannot reserve its writer twice for the same request.

use std::{sync::Arc, time::Duration};

#[cfg(feature = "power-fixture")]
use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::{
        devices_v1::{
            Authority, Catalog, DeviceError, DeviceHost, DeviceSession, Endpoint, Operation,
            PermissionHold, SourceHold, SourceSession,
        },
        identity_v1::{Action, Admission, Caller},
    },
    observations::measurements_v1::SourceGeneration,
};
use prism3d_home_assistant::HomeAssistantDevices;
use prism3d_host_db::Transaction;
use prism3d_identity::sign_in::permissions;
use tokio::time::timeout;

use super::{Evidence, LocalIdentity, legacy_action};

// Bound the initial Host reservation and reject sessions that could expire
// during the two Machines checks, source acquisition and wire deadline.
const ADMISSION_WAIT: Duration = Duration::from_secs(5);
const SESSION_MARGIN: Duration = Duration::from_secs(60);

/// One release-local registration. Use the same provider for background
/// refresh and publication, not a second registry per caller.
pub struct LocalHomeAssistant {
    identity: LocalIdentity,
    provider: Arc<HomeAssistantDevices>,
}

impl LocalIdentity {
    /// Use the initial namespace of the saved Host source. An address
    /// replacement issues a new source, never a redirect of an assignment.
    #[must_use]
    pub fn installed_home_assistant(&self) -> LocalHomeAssistant {
        LocalHomeAssistant {
            identity: self.clone(),
            provider: Arc::new(HomeAssistantDevices::installed(
                self.inner.host.pool.clone(),
            )),
        }
    }

    /// Control only the device lifetime margin in loopback tests. Cookie
    /// verification and credential revocation still use normal sign-in checks.
    #[cfg(feature = "power-fixture")]
    #[must_use]
    pub fn with_device_clock(mut self, clock: fn() -> DateTime<Utc>) -> Self {
        self.device_clock = clock;
        self
    }

    /// Bind source configuration and admission to this exact Host database.
    #[must_use]
    pub fn home_assistant_devices(&self, generation: SourceGeneration) -> LocalHomeAssistant {
        LocalHomeAssistant {
            identity: self.clone(),
            provider: Arc::new(HomeAssistantDevices::manual(
                self.inner.host.pool.clone(),
                generation,
            )),
        }
    }

    async fn device_access(
        &self,
        caller: &Caller,
        action: Action,
    ) -> Result<(Admission, Transaction<'static>), DeviceError> {
        if !matches!(action, Action::ViewWorkshop | Action::Administer) {
            return Err(DeviceError::Forbidden);
        }
        let evidence = self.inner.audience.evidence::<Evidence>(caller)?;
        timeout(ADMISSION_WAIT, self.reserve(evidence, action))
            .await
            .or(Err(DeviceError::Unavailable))?
    }

    async fn reserve(
        &self,
        evidence: &Evidence,
        action: Action,
    ) -> Result<(Admission, Transaction<'static>), DeviceError> {
        let mut tx = self
            .inner
            .host
            .pool
            .begin_fence()
            .await
            .map_err(unavailable)?;
        let admission = match evidence {
            Evidence::Guest => {
                if action != Action::ViewWorkshop
                    || permissions::hold_sign_in_required(&mut tx)
                        .await
                        .map_err(unavailable)?
                {
                    return Err(DeviceError::Forbidden);
                }
                Admission::Guest
            }
            Evidence::Session(session) => {
                permissions::hold_grant(&mut tx, session, legacy_action(action))
                    .await
                    .map_err(unavailable)?
                    .ok_or(DeviceError::Forbidden)?;
                let through = u64::try_from(((self.device_clock)() + SESSION_MARGIN).timestamp())
                    .or(Err(DeviceError::Unavailable))?;
                if session.exp <= through {
                    return Err(DeviceError::Forbidden);
                }
                Admission::Profile(session.profile_id.into())
            }
        };
        Ok((admission, tx))
    }
}

fn unavailable(error: sqlx::Error) -> DeviceError {
    tracing::warn!(code = ?error.as_database_error().and_then(sqlx::error::DatabaseError::code), "cannot verify device authority");
    DeviceError::Unavailable
}

impl Authority for LocalIdentity {
    fn hold<'a>(&'a self, caller: &'a Caller, action: Action) -> Operation<'a, PermissionHold> {
        Box::pin(async move {
            let (admission, tx) = self.device_access(caller, action).await?;
            Ok(PermissionHold::from_guard(admission, tx))
        })
    }
}

impl LocalHomeAssistant {
    /// The release's trusted refresh and measurement publication handle.
    #[must_use]
    pub fn provider(&self) -> &HomeAssistantDevices {
        &self.provider
    }

    pub(crate) fn meter_source(&self) -> prism3d_contracts::host::devices_v1::MeterSource {
        prism3d_contracts::host::devices_v1::MeterSource::new(self.provider.clone())
    }

    /// Set the observation clock before sharing this connection in a test.
    #[cfg(feature = "power-fixture")]
    #[must_use]
    pub fn with_fixture_clock(
        mut self,
        clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
    ) -> Self {
        let provider =
            Arc::into_inner(self.provider).expect("fixture clock set before registration");
        self.provider = Arc::new(provider.with_fixture_clock(clock));
        self
    }
}

impl DeviceHost for LocalHomeAssistant {
    fn discover(&self) -> Operation<'_, Option<Catalog>> {
        Box::pin(self.provider.refresh())
    }

    fn begin<'a>(&'a self, caller: &'a Caller, action: Action) -> Operation<'a, DeviceSession> {
        Box::pin(async move {
            let (admission, tx) = self.identity.device_access(caller, action).await?;
            Ok(DeviceSession::new(
                admission,
                Authorized {
                    provider: self.provider.clone(),
                    transaction: Some(tx),
                },
            ))
        })
    }
}

struct Authorized {
    provider: Arc<HomeAssistantDevices>,
    transaction: Option<Transaction<'static>>,
}

impl SourceSession for Authorized {
    fn acquire(&mut self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>> {
        Box::pin(async move {
            let tx = self.transaction.take().ok_or(DeviceError::Forbidden)?;
            self.provider.hold_manual_in(tx, endpoint).await
        })
    }
}
