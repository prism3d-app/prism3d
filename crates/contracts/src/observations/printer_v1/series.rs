use uuid::Uuid;

use crate::{
    machines::MachineId,
    observations::measurements_v1::{BindingRevision, Capability, ChannelId, Series},
};

/// Printer channels share one dedicated source namespace. A new connection
/// revision cannot reuse the previous generation, even at the same address.
#[must_use]
pub fn series(
    machine: MachineId,
    revision: BindingRevision,
    capability: Capability,
    channel: ChannelId,
) -> Series {
    let id = Uuid::from(machine);
    let source = Uuid::new_v5(
        &Uuid::NAMESPACE_URL,
        format!("prism3d:machines:printer-source:{id}").as_bytes(),
    );
    Series {
        source: source.into(),
        generation: Uuid::from(revision).into(),
        device: id.into(),
        capability,
        channel,
    }
}
