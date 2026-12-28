//! An ordered inventory uses the deployment's existing admission boundary.
//! It must not start the Settings monitor or install the legacy inbox.

use std::sync::Arc;

use axum::Router;
use prism3d_host::{Host, HostPool, LocalIdentity};
use prism3d_identity::ingress::Ingress;
use tokio::task::JoinSet;

use super::Sources;
use crate::{
    Admission, Mode, Settings, StartError, app, automatic, catalog, ingress, standalone, startup,
};

/// The release supplies its actual verification port, not a pre-checked role.
pub enum MonitorAdmission {
    Workshop(Host, Arc<LocalIdentity>),
    Standalone(Host),
    Supervisor(HostPool, Ingress),
}

impl Sources {
    /// Mount the ordered inventory and its recovery worker without Machines
    /// or a second sensor monitor. The caller owns the source publishers.
    /// Packaged startup does not select this path.
    ///
    /// # Errors
    /// Refuse legacy sources, mismatched admission and unsafe inventory.
    pub async fn mount_ordered(
        &self,
        settings: &Settings,
        admission: MonitorAdmission,
    ) -> Result<Router, StartError> {
        let inputs = self
            .ordered_inputs()
            .ok_or("Ordered dryer inputs required.")?;
        let identity = match (&admission, settings.mode) {
            (MonitorAdmission::Workshop(_, identity), Mode::Bundled) => Some(identity.clone()),
            (MonitorAdmission::Standalone(_), Mode::Standalone)
            | (MonitorAdmission::Supervisor(_, _), Mode::HomeAssistant) => None,
            _ => return Err("Filament admission does not match the deployment.".into()),
        };
        let mut state = startup::start_workers(
            settings,
            inputs.inventory.clone(),
            catalog::load(&settings.catalog)?,
            identity,
            self,
        )
        .await?;
        let mut workers = JoinSet::new();
        workers.spawn(automatic::watch(state.pool.clone(), self.clone()));
        state.recovery = Some(Arc::new(workers));
        let local = match admission {
            MonitorAdmission::Workshop(host, identity) => {
                Admission::Bundled(host, identity, "index.html")
            }
            MonitorAdmission::Standalone(host) => Admission::Standalone(standalone::LocalHost {
                identity: host,
                settings: Router::new(),
            }),
            MonitorAdmission::Supervisor(host, verifier) => {
                return ingress::ordered(state, self.clone(), host, verifier, &settings.web_root)
                    .await;
            }
        };
        Ok(app(state, &settings.web_root, local, self.clone()))
    }
}
