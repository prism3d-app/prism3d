//! Select the Workshop's documents and register their admitted app routes.

mod production;

use std::path::Path;
use std::sync::Arc;

use axum::http::{HeaderName, HeaderValue};
use axum::{Router, routing::get};
use prism3d_identity::Host;
use tower_http::services::ServeFile;
use tower_http::set_header::SetResponseHeaderLayer;

use crate::{HomeAssistantMonitor, Reach, SettingsKey};

#[derive(Clone, Copy)]
pub enum WorkshopProfile {
    WithoutWorkflow,
    WithWorkflow,
    WithoutProjects,
}

impl WorkshopProfile {
    /// Select documents for the Workshop after its app registrations succeed.
    pub fn configured(production_installed: bool) -> Self {
        Self::select(
            std::env::var("PROJECTS_PROFILE").ok().as_deref(),
            production_installed,
        )
    }

    fn select(value: Option<&str>, production_installed: bool) -> Self {
        match value {
            Some("without_projects") => Self::WithoutProjects,
            _ if production_installed => Self::WithWorkflow,
            _ => Self::WithoutWorkflow,
        }
    }

    /// The matching built entry in the Host and bundled owner distributions.
    pub const fn document(self) -> &'static str {
        match self {
            Self::WithoutWorkflow => "index.html",
            Self::WithWorkflow => "with-workflow.html",
            Self::WithoutProjects => "without-projects.html",
        }
    }

    /// Only a Workshop with Workspace installed offers CAD agent turns.
    /// Standalone Filament uses the shared settings routes alone.
    pub fn settings_routes(
        self,
        host: &Host,
        key: Option<Arc<SettingsKey>>,
        reach: Reach,
        monitor: HomeAssistantMonitor,
    ) -> Router {
        let settings = crate::settings_routes(host, key.clone(), reach.clone(), monitor);
        match self {
            Self::WithoutProjects => settings,
            Self::WithoutWorkflow | Self::WithWorkflow => {
                settings.merge(prism3d_ai::cad_routes(host.clone(), key, reach))
            }
        }
    }

    pub(super) fn pages<S>(self, host: &Host, root: &Path) -> Router<S>
    where
        S: Clone + Send + Sync + 'static,
    {
        let mut routes = Router::new();
        if !matches!(self, Self::WithoutProjects) {
            // Check the session here too: a direct request must not obtain the shell.
            let documents = Router::new().route_service(
                "/_prism3d/release/projects",
                ServeFile::new(root.join("projects").join(self.document())),
            );
            routes = crate::admission::private_routes(host.clone(), documents);
        }
        if matches!(self, Self::WithWorkflow) {
            let queue = get(production::page);
            routes = routes.merge(
                Router::new()
                    .route("/printers/queue", queue.clone())
                    .route("/printers/queue/uploads", queue.clone())
                    .route("/printers/queue/uploads/{id}", queue)
                    .with_state(host.clone()),
            );
        }
        routes.layer(SetResponseHeaderLayer::overriding(
            HeaderName::from_static("x-prism3d-document"),
            HeaderValue::from_static("host"),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::WorkshopProfile;

    #[test]
    fn the_configured_release_cannot_enable_the_queue_without_its_module() {
        assert_ne!(
            WorkshopProfile::configured(false).document(),
            "with-workflow.html"
        );
    }

    #[test]
    fn the_workshop_document_follows_registered_workflow_and_projects() {
        for (projects, production, document) in [
            (None, false, "index.html"),
            (Some("with_projects"), false, "index.html"),
            (Some("with_projects"), true, "with-workflow.html"),
            (Some("without_projects"), false, "without-projects.html"),
            (Some("without_projects"), true, "without-projects.html"),
        ] {
            assert_eq!(
                WorkshopProfile::select(projects, production).document(),
                document,
            );
        }
    }
}
