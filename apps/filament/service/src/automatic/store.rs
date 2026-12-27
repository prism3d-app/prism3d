use crate::database::{Engine, Pool, Transaction, clock, query_tx};
mod sessions;

use sea_query::{Expr, ExprTrait, Func, LockType, OnConflict, Query, SelectStatement};
use serde::Serialize;
use sqlx::types::Json;
use uuid::Uuid;

use super::{Config, Time, Visit, assisted, worker};
use crate::place_climate::{MeterScope, MeterSource, Sources, dryer_scope};
use crate::{Failure, access::Admin, places};

pub(super) async fn clock_and_meter(
    db: &mut Transaction<'_>,
    place: Uuid,
    meter: MeterScope<'_>,
) -> sqlx::Result<(Time, Option<Uuid>)> {
    let clock = clock(db.engine());
    let MeterScope::Legacy(meter) = meter else {
        let now = query_tx!(
            &mut *db,
            Query::select().expr(clock),
            query_scalar_with,
            fetch_one
        )?;
        let scope = dryer_scope(db, place, now).await?;
        return Ok((now, scope.map(|s| s.binding().power().revision.into())));
    };
    query_tx!(
        db,
        Query::select()
            .expr(clock)
            .expr(meter_at(place, meter).column("revision").take()),
        query_as_with,
        fetch_one
    )
}

fn meter_at(
    place: Uuid,
    meter: Option<prism3d_contracts::host::configuration_v1::SourceId>,
) -> SelectStatement {
    Query::select()
        .from("dryer_meters")
        .and_where(Expr::col("place_id").eq(place))
        .and_where(Expr::col("source_id").eq(meter.map(Uuid::from)))
        .take()
}

// Unlike PostgreSQL, SQLite's scalar MIN/MAX return NULL if any argument is NULL.
pub(super) fn visit_start(engine: Engine, arrival: Expr, start: Time) -> Expr {
    let start = Expr::val(start);
    let arrival = visit_bound(engine, arrival, &start);
    Func::greatest([arrival, start]).into()
}

pub(super) fn visit_end(engine: Engine, departure: Expr, end: Time) -> Expr {
    let end = Expr::val(end);
    let departure = visit_bound(engine, departure, &end);
    Func::least([departure, end]).into()
}

fn visit_bound(engine: Engine, bound: Expr, fallback: &Expr) -> Expr {
    match engine {
        Engine::Postgres => bound,
        Engine::Sqlite => Func::coalesce([bound, fallback.clone()]).into(),
    }
}

pub(super) async fn lock_dryer(db: &mut Transaction<'_>, code: &str) -> Result<Uuid, Failure> {
    let (place, kind): (Uuid, String) = query_tx!(
        db,
        Query::select()
            .columns(["id", "kind"])
            .from("places")
            .and_where(Expr::col("code").eq(places::normal(code)))
            // Serialize edits without blocking the worker's FK checks while
            // we wait for its dryer_settings update lock.
            .lock(LockType::NoKeyUpdate),
        query_as_with,
        fetch_optional
    )?
    .ok_or_else(places::no_place)?;
    if kind != "dryer" {
        return Err(Failure::Refused("Choose a dryer.".into()));
    }
    Ok(place)
}

pub(super) async fn configure(
    admin: Admin,
    code: &str,
    config: Option<Config>,
    sources: &Sources,
) -> Result<(), Failure> {
    let mut authority = admin.fence().await?;
    let source = sources
        .meter_source_with(authority.host_transaction())
        .await?;
    let mut tx = authority.begin().await?;
    let meter = source.scope();
    let place = lock_dryer(&mut tx, code).await?;
    let outage = if config.is_none() {
        worker::Outage::Interrupt
    } else {
        worker::Outage::Retry
    };
    let mut detector = worker::advance(&mut tx, place, meter, outage).await?;
    if detector.active().is_some() || assisted::active(&mut tx, place).await?.is_some() {
        return Err(Failure::Conflict(
            "Wait until this drying session ends before changing detection.".into(),
        ));
    }
    if let Some(config) = config {
        if clock_and_meter(&mut tx, place, meter).await?.1.is_none() {
            return Err(Failure::Conflict(
                "Link a power meter to this dryer first.".into(),
            ));
        }
        detector.reconfigure();
        save_config(
            &mut tx,
            place,
            config,
            detector,
            matches!(meter, MeterScope::Ordered(_)),
        )
        .await?;
        seed_visits(&mut tx, place).await?;
    } else {
        query_tx!(
            &mut *tx,
            Query::delete()
                .from_table("dryer_settings")
                .and_where(Expr::col("place_id").eq(place)),
            query_with,
            execute
        )?;
    }
    admin.commit(tx).await
}

pub(super) fn encode_json(value: impl Serialize) -> sqlx::Result<serde_json::Value> {
    serde_json::to_value(value).map_err(|error| sqlx::Error::Encode(Box::new(error)))
}

async fn save_config(
    db: &mut Transaction<'_>,
    place: Uuid,
    config: Config,
    detector: super::detector::Detector,
    ordered: bool,
) -> sqlx::Result<()> {
    const CONFIG: [&str; 5] = [
        "start_watts",
        "standby_watts",
        "start_seconds",
        "stop_seconds",
        "detector",
    ];
    let clock = clock(db.engine());
    query_tx!(
        db,
        Query::insert()
            .into_table("dryer_settings")
            .columns(["place_id", "ordered_inputs"].into_iter().chain(CONFIG))
            .values_panic([
                place.into(),
                ordered.into(),
                config.start_watts.into(),
                config.standby_watts.into(),
                config.start_seconds.into(),
                config.stop_seconds.into(),
                encode_json(detector)?.into(),
            ])
            .on_conflict(
                OnConflict::column("place_id")
                    .update_columns(CONFIG)
                    .value("tracking", false)
                    .value("input_cursor", Expr::null())
                    .value("input_review", false)
                    .value("enabled_at", clock)
                    .to_owned(),
            ),
        query_with,
        execute
    )?;
    Ok(())
}

async fn seed_visits(db: &mut Transaction<'_>, place: Uuid) -> sqlx::Result<()> {
    let contents = Query::select()
        .columns(["place_id", "spool_id"])
        .from("dryer_contents")
        .and_where(Expr::col("place_id").eq(place))
        .lock(LockType::Share)
        .take();
    query_tx!(
        db,
        Query::insert()
            .into_table("dryer_visits")
            .columns(["place_id", "spool_id"])
            .select_from(contents)
            .expect("the contents selections match the visit columns")
            .on_conflict(OnConflict::new().do_nothing().to_owned()),
        query_with,
        execute
    )?;
    Ok(())
}

pub(super) async fn settings(
    db: &mut Transaction<'_>,
    place: Uuid,
    lock: Option<LockType>,
) -> sqlx::Result<Option<worker::Settings>> {
    let mut query = Query::select();
    query
        .columns([
            "start_watts",
            "standby_watts",
            "start_seconds",
            "stop_seconds",
            "detector",
            "enabled_at",
            "ordered_inputs",
            "input_cursor",
            "input_review",
        ])
        .from("dryer_settings")
        .and_where(Expr::col("place_id").eq(place));
    if let Some(lock) = lock {
        query.lock(lock);
    }
    query_tx!(db, query, query_as_with, fetch_optional)
}

#[derive(Serialize)]
pub(super) struct Dryer {
    power_linked: bool,
    meter_name: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    input_review: bool,
    config: Option<Config>,
    sessions: Vec<Session>,
}

#[derive(Serialize, sqlx::FromRow)]
struct Session {
    id: Uuid,
    revision: Uuid,
    status: String,
    reason: Option<String>,
    started_at: Time,
    ended_at: Option<Time>,
    detected_start: Option<Time>,
    detected_end: Option<Time>,
    last_reading: Option<Time>,
    watts: Option<f64>,
    corrected: bool,
    peak_watts: Option<f64>,
    energy_kwh: Option<f64>,
    target_temperature_celsius: Option<i32>,
    target_seconds: Option<i64>,
    peak_temperature_celsius: Option<f64>,
    power_interrupted: bool,
    spools: Json<Vec<Visit>>,
}

pub(super) async fn load(
    pool: &Pool,
    code: &str,
    admin: bool,
    source: MeterSource,
) -> Result<Dryer, Failure> {
    let meter = source.scope();
    let mut tx = pool.read().await?;
    let place = places::known(&mut tx, code).await?;
    let (power_linked, meter_name) = match meter {
        MeterScope::Legacy(source) => {
            let name: Option<String> = query_tx!(
                &mut tx,
                meter_at(place, source).column("device_name"),
                query_scalar_with,
                fetch_optional
            )?;
            (name.is_some(), name.filter(|_| admin))
        }
        MeterScope::Ordered(_) => (
            clock_and_meter(&mut tx, place, meter).await?.1.is_some(),
            None,
        ),
    };
    let settings = settings(&mut tx, place, None).await?;
    let mut sessions = sessions::list(&mut tx, place).await?;
    if let Some(run) = settings.as_ref().and_then(|s| s.detector.active()) {
        if let Some(plan) = sessions
            .iter_mut()
            .find(|session| session.status == "active")
        {
            if !plan.power_interrupted {
                plan.detected_start = Some(run.started());
                plan.last_reading = Some(run.last_reading());
                plan.watts = Some(run.watts);
                plan.peak_watts = Some(run.peak_watts);
                plan.energy_kwh = run.energy();
            }
        } else {
            sessions.insert(
                0,
                Session {
                    id: run.id,
                    revision: run.id,
                    status: "active".into(),
                    reason: None,
                    started_at: run.started(),
                    ended_at: None,
                    detected_start: Some(run.started()),
                    detected_end: None,
                    last_reading: Some(run.last_reading()),
                    watts: Some(run.watts),
                    corrected: false,
                    peak_watts: Some(run.peak_watts),
                    energy_kwh: run.energy(),
                    target_temperature_celsius: None,
                    target_seconds: None,
                    peak_temperature_celsius: None,
                    power_interrupted: false,
                    spools: Json(worker::visits(&mut tx, place, run.started()).await?),
                },
            );
        }
    }
    tx.commit().await?;
    Ok(Dryer {
        power_linked,
        meter_name,
        input_review: settings.as_ref().is_some_and(|s| s.input_review),
        config: settings.map(|s| s.config),
        sessions,
    })
}
