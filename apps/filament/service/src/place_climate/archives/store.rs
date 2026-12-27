use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::{
    filament::drying_v1::SessionId,
    observations::{
        dryer_inputs_v1::{DryerInputBinding, MeterBinding},
        measurements_v1::{BindingScope, TimeRange},
    },
};
use sea_query::{Expr, ExprTrait, JoinType, Order, Query};
use uuid::Uuid;

use super::{DryingCapture, Edges, Outcome};
use crate::{
    database::{Pool, Transaction, query_tx},
    place_climate::channels::{COLUMNS, Saved},
};

#[derive(sqlx::FromRow)]
struct Session {
    place_id: Uuid,
    revision: Uuid,
    meter_revision: Uuid,
    detected_start: DateTime<Utc>,
    detected_end: Option<DateTime<Utc>>,
    last_reading: DateTime<Utc>,
    detector_edges: sqlx::types::Json<Edges>,
    energy_kwh: Option<f64>,
}

pub(super) async fn resolve(
    pool: &Pool,
    session: SessionId,
) -> sqlx::Result<Option<DryingCapture>> {
    let mut db = pool.read().await?;
    let Some(run) = terminal(&mut db, session)
        .await?
        .filter(Session::consistent)
    else {
        return Ok(None);
    };
    let meters = meters(&mut db, &run).await?;
    Ok(run.capture(session, meters))
}

async fn terminal(db: &mut Transaction<'_>, session: SessionId) -> sqlx::Result<Option<Session>> {
    let competing = Query::select()
        .expr(Expr::val(1))
        .from_as("dryer_sessions", "other")
        .and_where(Expr::col(("other", "place_id")).equals(("d", "place_id")))
        .and_where(Expr::col(("other", "id")).ne(Uuid::from(session)))
        .and_where(Expr::col(("other", "detected_start")).lte(Expr::col(("d", "last_reading"))))
        .and_where(Expr::col(("other", "last_reading")).gte(Expr::col(("d", "detected_start"))))
        .take();
    let completed = Expr::col("ended_at")
        .equals("detected_end")
        .and(Expr::col("detected_end").lte(Expr::col("last_reading")));
    let interrupted = Expr::col("reason")
        .eq("interrupted")
        .and(Expr::col("detected_end").is_null())
        .and(Expr::col("ended_at").is_null());
    query_tx!(
        db,
        Query::select()
            .columns(
                [
                    "place_id",
                    "revision",
                    "meter_revision",
                    "detected_start",
                    "detected_end",
                    "last_reading",
                    "detector_edges",
                    "energy_kwh",
                ]
                .map(|column| ("d", column))
            )
            .from_as("dryer_sessions", "d")
            .join(
                JoinType::InnerJoin,
                "places",
                Expr::col("place_id").equals(("places", "id"))
            )
            .and_where(Expr::col(("d", "id")).eq(Uuid::from(session)))
            .and_where(Expr::col("kind").eq("dryer"))
            .and_where(Expr::col("active").not())
            .and_where(Expr::col("corrected").not())
            .and_where(Expr::col("power_interrupted").not())
            .and_where(Expr::col("meter_revision").is_not_null())
            .and_where(Expr::col("detector_edges").is_not_null())
            .and_where(Expr::col("detected_start").gte(Expr::col("started_at")))
            .and_where(Expr::col("last_reading").gt(Expr::col("detected_start")))
            .and_where(Expr::not_exists(competing))
            .and_where(completed.or(interrupted)),
        query_as_with,
        fetch_optional
    )
}

#[derive(sqlx::FromRow)]
struct Meter {
    #[sqlx(flatten)]
    saved: Saved,
    retired_at: Option<DateTime<Utc>>,
}

async fn meters(db: &mut Transaction<'_>, run: &Session) -> sqlx::Result<Vec<BindingScope>> {
    // Include every overlap, not just assignments still open today or ones
    // that span the whole interval. Even a partial replacement is ambiguous.
    let rows: Vec<Meter> = query_tx!(
        db,
        Query::select()
            .columns(COLUMNS)
            .column("retired_at")
            .from("place_channels")
            .and_where(Expr::col("place_id").eq(run.place_id))
            .and_where(Expr::col("role").is_in(["power", "energy"]))
            .and_where(Expr::col("assigned_at").lte(run.last_reading))
            .and_where(
                Expr::col("retired_at")
                    .is_null()
                    .or(Expr::col("retired_at").gt(run.detected_start))
            )
            .order_by_expr(Expr::col("role").eq("power"), Order::Desc)
            // One power, at most one counter; the third proves ambiguity.
            .limit(3),
        query_as_with,
        fetch_all
    )?;
    rows.into_iter()
        .map(|row| {
            let mut assignment = row.saved.assignment()?;
            assignment.until = row.retired_at;
            assignment.scope().ok_or(sqlx::Error::RowNotFound)
        })
        .collect()
}

impl Session {
    fn consistent(&self) -> bool {
        let exact = &self.detector_edges;
        let micros = |time: DateTime<Utc>| time.timestamp_micros();
        micros(exact.start) == micros(self.detected_start)
            && exact.end.map(micros) == self.detected_end.map(micros)
            && micros(exact.last) == micros(self.last_reading)
            && exact.end.is_none_or(|end| end <= exact.last)
    }

    fn capture(self, session: SessionId, meters: Vec<BindingScope>) -> Option<DryingCapture> {
        let identifiers = [Uuid::from(session), self.place_id, self.revision];
        if identifiers.iter().any(Uuid::is_nil)
            || !self.pair_matches(&meters)
            || meters.iter().any(|m| !self.covers_evidence(*m))
        {
            return None;
        }
        let edges = self.detector_edges.0;
        let (outcome, end) = match edges.end {
            Some(end) => (Outcome::Succeeded, end),
            // The detector did not see a finish. Include the last known point
            // in a half-open selection without claiming any later sample.
            None => (
                Outcome::Interrupted,
                edges.last.checked_add_signed(TimeDelta::nanoseconds(1))?,
            ),
        };
        Some(DryingCapture {
            session,
            place: self.place_id.into(),
            revision: self.revision,
            range: TimeRange::new(edges.start, end)?,
            outcome,
            meters,
        })
    }

    fn pair_matches(&self, meters: &[BindingScope]) -> bool {
        let meter = |scope: &BindingScope| MeterBinding {
            revision: scope.revision,
            series: scope.series,
        };
        let (power, energy) = match meters {
            [power] if self.energy_kwh.is_none() => (meter(power), None),
            [power, energy] => (meter(power), Some(meter(energy))),
            _ => return false,
        };
        Uuid::from(power.revision) == self.meter_revision
            && DryerInputBinding::try_new(self.place_id.into(), power, energy).is_ok()
    }

    fn covers_evidence(&self, meter: BindingScope) -> bool {
        let series = meter.series;
        let identifiers = [
            Uuid::from(meter.revision),
            series.source.into(),
            series.generation.into(),
            series.device.into(),
            series.channel.into(),
        ];
        // The final confirmation can be later than the first standby edge.
        !identifiers.iter().any(Uuid::is_nil)
            && meter.contains(self.detector_edges.start)
            && meter.contains(self.detector_edges.last)
    }
}
