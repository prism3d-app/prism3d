use sea_query::{Expr, ExprTrait, Query};
use serde::{Deserialize, Serialize};

use crate::database::{Transaction, query_tx};
use crate::error::{ApiError, ApiResult, internal};
use crate::printers::parts::input::{invalid, revision};

use super::super::input::Kind;
use super::super::wear::{self, Totals, WEAR_COLUMNS};
use super::{
    Actor, CHANGED, Event, PARTS, PartId, Place, PrinterId, history, lock_part, lock_printers,
};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(in crate::printers::parts::individual) enum WearUpdate {
    MarkWorn {
        revision: i32,
    },
    Correct {
        revision: i32,
        expected: Totals,
        totals: Totals,
    },
}

impl WearUpdate {
    pub(in crate::printers::parts::individual) fn revision(&self) -> i32 {
        match self {
            Self::MarkWorn { revision } | Self::Correct { revision, .. } => *revision,
        }
    }

    pub(in crate::printers::parts::individual) fn validate(self) -> ApiResult<Self> {
        revision(self.revision())?;
        if let Self::Correct { totals, .. } = self {
            // Keep the saved counters exact in browser reads.
            if totals
                .values()
                .into_iter()
                .flatten()
                .any(|n| !(0..=(1_i64 << 53) - 1).contains(&n))
            {
                return Err(invalid(
                    "Wear totals must be nonnegative and within the supported range.",
                ));
            }
        }
        Ok(self)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(super) enum WearChange {
    MarkedWorn,
    Corrected { previous: Totals, totals: Totals },
}

pub(in crate::printers::parts::individual) async fn change_wear(
    tx: &mut Transaction<'_>,
    id: PartId,
    source: Option<PrinterId>,
    update: WearUpdate,
    actor: Actor,
) -> ApiResult<()> {
    lock_printers(tx, source, None).await?;
    let part = lock_part(tx, id, update.revision()).await?;
    if part.place == Place::Retired {
        return Err(ApiError::CodedConflict {
            code: "part_retired",
            reason: "Wear cannot be changed for a retired part.",
        });
    }
    let revision = part.revision + 1;
    let mut save = Query::update();
    save.table(PARTS)
        .value("revision", revision)
        .and_where(Expr::col("id").eq(id.0));
    let change = match update {
        WearUpdate::MarkWorn { .. } if part.worn => return Ok(()),
        WearUpdate::MarkWorn { .. } => {
            save.value("worn", true);
            WearChange::MarkedWorn
        }
        WearUpdate::Correct {
            expected, totals, ..
        } => {
            check_metrics(&part.details.kind, totals)?;
            let previous = wear::totals(tx, id.0)
                .await
                .map_err(internal("read wear before correction"))?;
            if previous != expected {
                return Err(CHANGED);
            }
            if previous == totals {
                return Ok(());
            }
            save.value("wear_revision", revision);
            for ((_, baseline), value) in WEAR_COLUMNS.into_iter().zip(totals.values()) {
                save.value(baseline, value);
            }
            WearChange::Corrected { previous, totals }
        }
    };
    query_tx!(tx, save, query_with, execute).map_err(internal("save individual part wear"))?;
    history::append(
        tx,
        id,
        revision,
        Event::Wear {
            place: &part.place,
            change,
        },
        &actor,
    )
    .await
}

fn check_metrics(kind: &Kind, totals: Totals) -> ApiResult<()> {
    if !matches!(kind, Kind::Plate) && totals.prints.is_some()
        || !matches!(kind, Kind::Nozzle)
            && (totals.planned_filament_mg.is_some()
                || totals.planned_abrasive_filament_mm.is_some())
    {
        return Err(invalid("A wear total does not apply to this kind of part."));
    }
    Ok(())
}
