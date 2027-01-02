//! Printers: their connections, what they report, how they are stored, and their API.

mod access;
pub(crate) mod automation_jobs;
mod bambu;
mod camera;
mod changes;
mod controls;
mod drying;
mod errors;
mod events;
mod fans;
mod finish_photo;
mod hardware;
mod history;
pub(crate) mod hours;
mod http;
mod inputs;
pub(crate) mod job_alerts;
mod job_records;
mod jobs;
mod maintenance;
mod materials;
mod models;
mod moonraker;
mod motion;
mod nozzle_cache;
mod overlays;
mod parts;
mod pictures;
mod plate;
mod plate_check;
mod plate_image;
mod positions;
pub(crate) mod print_records;
mod protocol;
mod prusalink;
mod recording;
mod recovery;
mod replay;
mod session;
mod slice_target;
mod status;
mod store;
mod temperatures;
mod timelapses;
pub mod transfer;
pub mod u1;
pub(crate) mod usage;
mod view;
mod workshop_fallback;

pub(crate) use access::authorize;
pub use bambu::tls::BambuTrust;
pub use camera::Cameras;
pub use camera::{BuddyTargets, buddy_camera_routes};
pub use changes::Changes;
pub use hardware::reported_hardware;
pub use history::capture_names;
pub(crate) use http::routes;
pub use http::{NewPrusaLinkSession, SharedCamera};
pub(crate) use maintenance::recommendations::seed_existing as seed_maintenance_recommendations;
pub use materials::{MaterialsPort, PlacementPort};
pub use models::Model;
pub(crate) use overlays::routes as overlay_routes;
pub(crate) use parts::wear::reconcile_abrasive_wear;
#[cfg(unix)]
pub use plate_check::PlateAdvisory;
#[cfg(unix)]
pub use plate_check::Probe as PlateProbe;
pub use protocol::Control;
pub use protocol::ControlError;
pub use protocol::Protocol;
pub use session::SendError;
pub use session::Sessions;
pub use session::resume;
pub use slice_target::slice_target_routes;
pub use store::NewPrinter;
pub use store::lock_idle;
pub(crate) use store::{Printer, list};
pub(crate) use timelapses::run_with_storage;
pub use timelapses::{ClipStorage, ClipStorageError, run_timelapses};
pub(crate) use workshop_fallback::workshop_fallback;

/// A printer identity must come from its configured origin. Never forward
/// printer credentials to a redirect destination or an environment proxy.
fn direct_client() -> Option<&'static reqwest::Client> {
    use std::sync::LazyLock;
    static DIRECT: LazyLock<Option<reqwest::Client>> = LazyLock::new(|| {
        reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .ok()
    });
    DIRECT.as_ref()
}
