//! A fixed historical interval exercises UTC tier edges without waiting for
//! a printer to age, or replaying an old job through today's live poller.

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::observations::{
    capture_v1::retention::{Rule, Target},
    measurements_v1::{
        BindingScope, Capability, Finite, MeasurementWriter, Observation, Quality, Reading,
        Resource, bind_producer,
    },
    printer_v1::series,
};
use prism3d_observations::{AgeTier, GraphExpiry, GraphPolicy};
use reqwest::StatusCode;
use serde_json::json;
use uuid::Uuid;

use super::{Workshop, common, get, refused};
use crate::machines_sql;

fn at(second: i64) -> DateTime<Utc> {
    DateTime::from_timestamp(946_684_800 + second, 0).unwrap()
}

async fn journal(w: &Workshop, id: Uuid, revision: Uuid, job: Uuid, channel: Uuid) {
    let peer = axum::Router::new().fallback(std::future::pending::<StatusCode>);
    let address = common::serve_fake(peer).await;
    let db = &w.db.pool;
    machines_sql!(
        db,
        sqlx::query(
            "insert into printers(id,name,address,connection_revision) values ($1,'Atlas',$2,$3)"
        )
        .bind(id)
        .bind(address)
        .bind(revision),
        execute
    )
    .unwrap();
    machines_sql!(
        db,
        sqlx::query(
            "insert into printer_history_bindings
         (printer_id,connection_revision,capability,channel,browser_key,first_seconds,first_nanos)
         values ($1,$2,'fan',$3,'fan:Part',$4,0)"
        )
        .bind(id)
        .bind(revision)
        .bind(channel)
        .bind(at(0).timestamp()),
        execute
    )
    .unwrap();
    machines_sql!(
        db,
        |time| sqlx::query(
            "insert into jobs(id,printer_id,observed_printer_id,observed_binding,recording_threshold,
             started_at,recorded_at,ended_at) values ($1,$2,$2,$3,'acceptance',$4,$4,$5)"
        )
        .bind(job)
        .bind(id)
        .bind(revision)
        .bind(time(at(1)))
        .bind(time(at(181))),
        execute
    )
    .unwrap();
    for (event, kind, second) in [(14, "started", 1), (15, "finished", 181)] {
        machines_sql!(
            db,
            |time| sqlx::query(
                "insert into job_events(id,job_id,kind,occurred_at) values ($1,$2,$3,$4)"
            )
            .bind(Uuid::from_u128(event))
            .bind(job)
            .bind(kind)
            .bind(time(at(second))),
            execute
        )
        .unwrap();
    }
}

async fn recorded(w: &Workshop) -> (String, BindingScope) {
    let id = Uuid::from_u128(10);
    let revision = Uuid::from_u128(11);
    let job = Uuid::from_u128(12);
    let channel = Uuid::from_u128(13);
    journal(w, id, revision, job, channel).await;
    // Install unbounded retention before the first poll. Even a failed
    // poll can otherwise expire the entire historical fixture.
    schedule(w).await;
    w.app.state.printer.resume().await.unwrap();
    let scope = BindingScope {
        resource: Resource::Machine(id.into()),
        revision: revision.into(),
        series: series(
            id.into(),
            revision.into(),
            Capability::FanSpeed,
            channel.into(),
        ),
        from: at(0),
        until: None,
    };
    w.owner
        .activate(scope.series.source, None, scope.series.generation)
        .await
        .unwrap();
    let path = format!(
        "{}/api/printers/{id}/prints/{job}/graph?capability=fan_speed&channel={channel}",
        w.app.url
    );
    (path, scope)
}

async fn schedule(w: &Workshop) {
    let mut settings = w.history.settings(&w.editor).await.unwrap();
    let tier = AgeTier {
        after: TimeDelta::hours(1),
        resolution: TimeDelta::seconds(60),
    };
    settings.configuration.retention = vec![Rule {
        target: Target::Workshop,
        graph: Some(GraphPolicy::new(vec![tier], None).unwrap()),
        pre_event: None,
    }]
    .try_into()
    .unwrap();
    w.history
        .apply(&w.editor, settings, Utc::now())
        .await
        .unwrap();
}

async fn measurements(w: &Workshop, scope: BindingScope) {
    let (grant, access) = bind_producer(scope.series);
    let writer = w.owner.writer(access);
    for (second, value) in [
        (0, 98.0),
        (1, 0.0),
        (60, 10.0),
        (61, 20.0),
        (62, 30.0),
        (120, 70.0),
        (121, 80.0),
        (180, 90.0),
        (181, 99.0),
    ] {
        let row = Observation {
            series: scope.series,
            id: Uuid::from_u128(second.try_into().unwrap()).into(),
            observed_at: at(second),
            reading: Reading::Available {
                quality: Quality::Measured,
                value: Finite::new(value).unwrap(),
                target: None,
            },
        };
        writer.submit(&grant, row).await.unwrap();
    }
}

#[tokio::test]
async fn old_jobs_use_todays_tiers_exact_subranges_and_only_in_job_samples() {
    let w = Workshop::new().await;
    let (path, scope) = recorded(&w).await;
    measurements(&w, scope).await;
    let graph = get(&path).await;
    assert_eq!(graph["from"], json!(at(1)));
    assert_eq!(graph["to"], json!(at(181)));
    assert_eq!(graph["unit"], "percent");
    assert_eq!(graph["capability"], "fan_speed");
    assert_eq!(graph["resolution_seconds"], 60.0);
    assert_eq!(
        graph["stats"],
        json!({"count":7,"min":0.0,"max":90.0,"mean":300.0/7.0})
    );
    assert_eq!(graph["points"].as_array().unwrap().len(), 4);
    assert_eq!(graph["points"][0]["value"], 0.0);
    assert_eq!(
        graph["points"][1],
        json!({
            "from":at(60),"to":at(62)+TimeDelta::nanoseconds(1),"last_target":null,
            "stats":{"count":3,"min":10.0,"max":30.0,"mean":20.0},"resolution_seconds":60.0
        })
    );
    assert_eq!(graph["points"][2]["stats"]["count"], 2);
    assert_eq!(graph["points"][3]["value"], 90.0);
    assert_eq!(graph["latest"], graph["points"][3]);
    let zoom = get(&format!(
        "{path}&from=2000-01-01T00:01:01Z&to=2000-01-01T00:01:03Z"
    ))
    .await;
    assert_eq!(
        zoom["stats"],
        json!({"count":2,"min":20.0,"max":30.0,"mean":25.0})
    );
    assert_eq!(zoom["resolution_seconds"], json!(null));
    assert_eq!(zoom["points"].as_array().unwrap().len(), 2);
    w.owner
        .expire_graph(scope.into(), GraphExpiry::Before(at(120)))
        .await
        .unwrap();
    let pruned = get(&path).await;
    assert_eq!(
        pruned["gaps"],
        json!([{"from":at(1),"to":at(120),"reason":"expired"}])
    );
    assert_eq!(
        pruned["stats"],
        json!({"count":3,"min":70.0,"max":90.0,"mean":80.0})
    );
    w.owner
        .expire_graph(scope.into(), GraphExpiry::Clear)
        .await
        .unwrap();
    let empty = get(&path).await;
    assert_eq!(
        empty["gaps"],
        json!([{"from":at(1),"to":at(181),"reason":"expired"}])
    );
    assert_eq!(empty["points"], json!([]));
    assert_eq!(empty["stats"], json!(null));
}

#[tokio::test]
async fn a_channel_or_range_cannot_expand_the_selected_print() {
    let w = Workshop::new().await;
    let (path, _) = recorded(&w).await;
    for query in [
        "from=2000-01-01T00:00:00Z",
        "to=2000-01-01T00:03:01.000000001Z",
    ] {
        refused(&format!("{path}&{query}"), StatusCode::UNPROCESSABLE_ENTITY).await;
    }
    refused(
        &path.replace("fan_speed", "temperature"),
        StatusCode::NOT_FOUND,
    )
    .await;
    refused(&format!("{path}&budget=99999"), StatusCode::BAD_REQUEST).await;
    refused(&format!("{path}&from=invalid"), StatusCode::BAD_REQUEST).await;
}

async fn dense_interval(w: &Workshop, scope: BindingScope, quality: Quality) {
    let (grant, access) = bind_producer(scope.series);
    let writer = w.owner.writer(access);
    for n in 0..361_u32 {
        writer
            .submit(
                &grant,
                Observation {
                    series: scope.series,
                    id: Uuid::from_u128(u128::from(n) + 1).into(),
                    observed_at: at(2) + TimeDelta::milliseconds(i64::from(n)),
                    reading: Reading::Available {
                        quality,
                        value: Finite::new(if n == 360 { 0.0 } else { 50.0 }).unwrap(),
                        target: None,
                    },
                },
            )
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn a_dense_measured_print_fits_the_budget_without_losing_the_last_reading_or_its_weight() {
    let w = Workshop::new().await;
    let (path, scope) = recorded(&w).await;
    dense_interval(&w, scope, Quality::Measured).await;
    let graph = get(&path).await;
    let points = graph["points"].as_array().unwrap();
    assert!(points.len() <= 360);
    assert_eq!(graph["gaps"], json!([]));
    assert_eq!(graph["latest"]["value"], 0.0);
    assert_eq!(
        graph["stats"],
        json!({"count":361,"min":0.0,"max":50.0,"mean":18000.0/361.0})
    );
    let represented: u64 = points
        .iter()
        .map(|p| p["stats"]["count"].as_u64().unwrap_or(1))
        .sum();
    assert_eq!(represented, 361);
}

#[tokio::test]
async fn estimates_cannot_be_averaged_to_fit_the_display_budget() {
    let w = Workshop::new().await;
    let (path, scope) = recorded(&w).await;
    dense_interval(&w, scope, Quality::Estimated).await;
    let refused = reqwest::get(&path).await.unwrap();
    assert_eq!(refused.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        refused.json::<serde_json::Value>().await.unwrap()["code"],
        "point_budget"
    );
    let shorter = get(&format!("{path}&to=2000-01-01T00:00:02.360Z")).await;
    assert_eq!(shorter["points"].as_array().unwrap().len(), 360);
    assert_eq!(shorter["latest"]["quality"], "estimated");
    assert_eq!(shorter["stats"], json!(null));
}
