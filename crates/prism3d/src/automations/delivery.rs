//! Translate between the rule owner's ports and the same local Host that
//! granted authority. Keep receipt inspection separate from execution.

use std::sync::Arc;

use automations_service::ports::{self, Notification, SendOutcome};
use prism3d_contracts::{
    automations_v1::{
        ActionId, Destination, Error, Fact, Operation, OutcomeOfDelivery, Rule, Status,
    },
    host::automation_access_v1::{AdminHold, RunHold},
};
use prism3d_host::{LocalAutomationPermissions, notifications::automation as host};

use super::{Delivery, NotificationDelivery, References};

struct Host(host::Delivery);
struct Receipts(host::Receipts);
struct Admin(host::Admin);
struct Bound(host::Bound);

pub(super) struct Registered {
    pub delivery: Arc<dyn Delivery>,
    pub receipts: Option<Box<dyn ports::Receipts>>,
}

pub(super) fn bind(
    permissions: &LocalAutomationPermissions,
    source: &NotificationDelivery,
) -> Registered {
    match source {
        NotificationDelivery::Host { key, lineage } => {
            let (delivery, receipts) = permissions.notifications(key.clone(), lineage.clone());
            Registered {
                delivery: Arc::new(Host(delivery)),
                receipts: Some(Box::new(Receipts(receipts))),
            }
        }
        NotificationDelivery::Supplied(port) => Registered {
            delivery: port.clone(),
            receipts: None,
        },
    }
}

impl Delivery for Host {
    fn admin(&self, hold: &AdminHold) -> Result<Box<dyn References>, Error> {
        Ok(Box::new(Admin(self.0.admin(hold)?)))
    }

    fn bind<'a>(&'a self, hold: &'a RunHold) -> Operation<'a, Box<dyn Notification>> {
        Box::pin(
            async move { Ok(Box::new(Bound(self.0.bind(hold).await?)) as Box<dyn Notification>) },
        )
    }
}

impl References for Admin {
    fn visible(&self, _: Rule) -> Operation<'_, ()> {
        // Local Host has no per-destination visibility policy for verified
        // Admins. History shows opaque references, not destination settings.
        Box::pin(async { Ok(()) })
    }

    fn enabled(&self, status: Status) -> Operation<'_, ()> {
        Box::pin(self.0.enabled(status.rule.notify))
    }
}

impl Notification for Bound {
    fn send(&self, action: ActionId, fact: Fact) -> SendOutcome<'_> {
        Box::pin(self.0.send(action, fact))
    }
}

impl ports::Receipts for Receipts {
    fn receipt(
        &self,
        action: ActionId,
        destination: Destination,
    ) -> Operation<'_, Option<OutcomeOfDelivery>> {
        Box::pin(self.0.receipt(action, destination))
    }
}
