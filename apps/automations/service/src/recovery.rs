//! Reconcile evidence only. There is no path from a receipt lookup to send,
//! checkpoint advancement, timer evaluation or a restore readiness decision.

use prism3d_contracts::automations_v1::{ActionId, Error, OutcomeOfDelivery, RuleId, Run};

use crate::{Automations, bounded, ports::Receipts, store::Journal};

// A slow Host cannot hold up a whole installation's journal in one call.
const PAGE: u16 = 16;

/// Results of one private recovery page. Neither count establishes that
/// Host and Automations were restored to the same point in time.
#[derive(Debug, PartialEq, Eq)]
#[must_use]
pub struct ReceiptPage {
    /// Attempts settled by a definitive receipt on this page.
    pub settled: usize,
    /// Attempts still requiring review, including missing receipts.
    pub unresolved: usize,
    /// Subset of unresolved attempts for which Host could not verify a receipt.
    /// Keep these private to recovery; a refusal does not block other lookups.
    pub lookup_errors: Vec<(ActionId, Error)>,
    /// Continue strictly after this action. Restart at `None` after a failure.
    pub next: Option<ActionId>,
}

impl Automations {
    /// Under exclusive release custody, consult Host for outstanding actions,
    /// including those outside the display window or on disabled revisions.
    /// Start at `None` and retain unresolved counts across pages. A completed
    /// scan never permits a worker to start without independent restore proof.
    ///
    /// # Errors
    /// Stops on unverifiable owner state. Host errors are reported for each
    /// attempt in `lookup_errors` and never settle the corresponding marker.
    /// Previously committed results survive interruption and are not retried.
    pub async fn reconcile_receipts(
        &mut self,
        receipts: &dyn Receipts,
        after: Option<ActionId>,
    ) -> Result<ReceiptPage, Error> {
        let _custody = self.custody()?;
        let attempts = self.store.pending(after, u64::from(PAGE) + 1).await?;
        let more = attempts.len() > usize::from(PAGE);
        let mut page = ReceiptPage {
            settled: 0,
            unresolved: 0,
            lookup_errors: Vec::new(),
            next: None,
        };
        for (id, run) in attempts.into_iter().take(usize::from(PAGE)) {
            let action = run.delivery.ok_or(Error::Store)?.action;
            let result = bounded(receipts.receipt(action, run.rule.notify)).await;
            match result {
                Ok(Some(outcome @ (OutcomeOfDelivery::Delivered | OutcomeOfDelivery::Failed))) => {
                    self.settle(id, run, outcome).await?;
                    page.settled += 1;
                }
                Ok(None | Some(OutcomeOfDelivery::Uncertain)) => page.unresolved += 1,
                Err(error) => {
                    page.lookup_errors.push((action, error));
                    page.unresolved += 1;
                }
            }
            page.next = more.then_some(action);
        }
        Ok(page)
    }

    async fn settle(
        &self,
        id: RuleId,
        original: Run,
        outcome: OutcomeOfDelivery,
    ) -> Result<(), Error> {
        // Private reconciliation can still settle a deleted rule's marker.
        let mut row = self.store.get(id).await?.ok_or(Error::Store)?;
        let mut resolved = original;
        let delivery = resolved.delivery.as_mut().ok_or(Error::Store)?;
        delivery.outcome = outcome;
        let action = delivery.action;
        let matching = row
            .state
            .history
            .iter_mut()
            .filter(|run| run.delivery.is_some_and(|d| d.action == action));
        for run in matching {
            if *run != original {
                return Err(Error::Store);
            }
            *run = resolved;
        }
        self.store
            .commit(&mut row, &[], Journal::Finish(resolved))
            .await?;
        Ok(())
    }
}
