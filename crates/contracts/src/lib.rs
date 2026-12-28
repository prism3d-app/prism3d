//! In-process contracts, not persistence models or HTTP APIs.
//!
//! Use the explicit version modules. The Cargo package version is not the
//! version of any individual contract.

mod ids;

/// Shared workshop rules, bounded evidence and configured notification actions.
pub mod automations_v1;

/// Filament owns physical inventory, placed spools, accounting and drying.
pub mod filament {
    pub mod completions_v1;
    pub mod drying_v1;
    pub mod ledger_v1;
    pub mod sensor_bindings_v1;
    pub mod stock_v1;
}

/// Host-owned caller identity and shared configuration.
pub mod host {
    pub mod ai_v1;
    pub mod automation_access_v1;
    pub mod configuration_v1;
    pub mod devices_v1;
    pub mod filament_access_v1;
    pub mod identity_v1;
    pub mod notification_attachments_v1;
    pub mod notifications_v1;
    pub mod production_access_v1;
    pub mod source_bindings_v1;
}

// All versions use the same release-local notion of a bound pair.
mod binding {
    use std::sync::Arc;

    #[derive(Clone)]
    pub(crate) struct Binding(Arc<()>);

    impl Binding {
        pub(crate) fn new() -> Self {
            Self(Arc::new(()))
        }

        pub(crate) fn matches(&self, other: &Self) -> bool {
            Arc::ptr_eq(&self.0, &other.0)
        }
    }
}

pub mod machines;

/// Workshop capture policy, measurement submission, scoped history and ordered recovery.
pub mod observations {
    pub mod archives_v1;
    pub mod capture_v1;
    pub mod dryer_inputs_v1;
    pub mod measurements_v1;
    pub mod printer_v1;
}

/// Projects-owned immutable input and retention.
pub mod projects {
    pub mod protected_input_v1;
}

/// Production owns queue reservations and confirmed dispatch instructions.
pub mod production {
    pub mod dispatch_v1;
}

/// Shared retention policy for published owner recovery feeds.
pub mod recovery_v1;

/// One whole-plate interface for browser and server slicers.
pub mod slicer_v2;

/// Host-coordinated owner images and exact managed object versions.
pub mod snapshots_v1;

/// Owner-image successor; not an installation manifest or readiness decision.
pub mod snapshot_owner_v2;

/// Owner-scoped access to managed bytes.
pub mod storage {
    pub mod objects_v1;
    pub mod temporary_v1;
    pub mod warnings_v1;
}
