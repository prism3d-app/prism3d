//! Reopen the recorder's interrupted capture through the actual HTTP boundary.

use std::sync::Arc;

use printer_service::print_archives::Reopen;
use prism3d_contracts::storage::objects_v1::ObjectRef;
use prism3d_storage::registry::{
    PlacementPolicy, TierTransition, TierTrigger, TransferRequest, TransferStatus,
};
use reqwest::{RequestBuilder, StatusCode};
use serde_json::Value;

use super::*;
use common::archives::Placement;

struct Fixture {
    w: Workshop,
    run: Run,
    sealed: Sealed,
    placement: Placement,
    root: tempfile::TempDir,
    database: Option<test_support::Postgres>,
}

impl Fixture {
    async fn new() -> Self {
        let w = Workshop::archiving().await;
        let (device, report) = watch::channel(("standby", 0.0, 25.0));
        let address = common::serve_fake(printer(report)).await;
        let id = Uuid::parse_str(&add(&w.app, &address).await).unwrap();
        let run = run(&w, &device, id.into(), 1.0).await;
        w.app.state.printer.sessions().stop(id);
        let root = tempfile::tempdir().unwrap();
        let path = root.path().canonicalize().unwrap();
        for folder in ["objects", "cold"] {
            tokio::fs::create_dir(path.join(folder)).await.unwrap();
        }
        let database = match w.db.pool.engine() {
            Engine::Postgres => Some(test_support::postgres().await),
            Engine::Sqlite => None,
        };
        let storage = registry(&path, database.as_ref()).await;
        let location = storage.register("local", "Archives").await.unwrap().id;
        let capture = restart_recorder(&w, run.terminal).await;
        let sealed = recover(&capture, run.terminal, location).await.unwrap();
        Self {
            w,
            run,
            sealed,
            root,
            database,
            placement: Placement::new(Arc::new(storage)),
        }
    }

    fn archives(&self) -> Archives<'_> {
        self.w
            .owner
            .archives(self.placement.objects.as_ref(), &self.placement.grant)
    }

    fn reader(&self, limits: ReadLimits) -> Arc<Reopen> {
        prism3d::print_archives(
            self.w.owner.clone(),
            self.placement.objects.clone(),
            self.placement.grant.clone(),
            limits,
        )
    }

    async fn finalize(&self) -> ObjectRef {
        let archives = self.archives();
        stage(&archives, &self.sealed).await;
        let linked = archives.finalize(ARCHIVE).await.unwrap();
        let [reference] = linked.objects.as_slice() else {
            panic!("one short heater capture must fit one frame");
        };
        *reference
    }

    async fn move_to_cold(&self, reference: ObjectRef) {
        use std::time::UNIX_EPOCH;
        let Placement {
            registry,
            objects,
            grant,
        } = &self.placement;
        let destination = registry.register("cold", "Cold tier").await.unwrap().id;
        let age = Duration::from_secs(60);
        let policy = PlacementPolicy {
            initial: self.sealed.plan().location,
            transition: Some(TierTransition {
                destination,
                trigger: TierTrigger::Age(age),
            }),
        };
        let saved = registry
            .admin(self.w.app.state.identity.as_ref())
            .save_policy(&admin(&self.w).await, None, "Tiered", policy)
            .await
            .unwrap();
        let assignment = objects
            .assign_policy(grant, common::archives::SUBJECT, None, saved.version)
            .await
            .unwrap();
        let permit = self
            .w
            .owner
            .authorize_transfer(ARCHIVE, 0, reference)
            .await
            .unwrap();
        let request = TransferRequest {
            id: Uuid::new_v4().into(),
            assignment,
            reference: permit.reference(),
            finalized_at: UNIX_EPOCH,
        };
        assert_eq!(
            objects
                .reserve_transfer(grant, request, UNIX_EPOCH + age)
                .await
                .unwrap(),
            Some(TransferStatus::Reserved)
        );
        objects.copy_transfer(grant, request).await.unwrap();
        drop(permit);
        let _switch = self
            .w
            .owner
            .authorize_transfer(ARCHIVE, 0, reference)
            .await
            .unwrap();
        objects.switch_transfer(grant, request).await.unwrap();
        assert_eq!(
            objects.transfer_status(grant, request).await.unwrap(),
            TransferStatus::Switched
        );
    }

    async fn serve(&self, reader: Arc<Reopen>) -> String {
        serve(&self.w, self.run.terminal.attempt, reader).await
    }

    fn expected(&self) -> Value {
        let terminal = self.run.terminal;
        let attempt = terminal.attempt;
        let [warm, hot] = &self.run.samples;
        json!({
            "printer_id":Uuid::from(attempt.target.machine),
            "job_id":Uuid::from(attempt.job),
            "channel":Uuid::from(attempt.binding.series.channel),
            "capability":"temperature", "unit":"celsius",
            "from":attempt.started_at, "to":terminal.ended_at,
            "state":"verified_partial",
            "observations":[
                {"at":warm.observed_at,"quality":"measured","value":51.25,"target":65.0},
                {"at":hot.observed_at,"quality":"measured","value":63.5,"target":65.0}
            ],
            "session_gaps":[{"from":attempt.started_at,"to":terminal.ended_at,"reason":"interrupted"}]
        })
    }
}

async fn with_archives(w: &Workshop, reader: Arc<Reopen>) -> String {
    let options = common::Options {
        sessions: w
            .app
            .state
            .printer
            .sessions()
            .clone()
            .with_print_archives(reader),
        ..Default::default()
    };
    common::serve_with(&w.db, options).await.url
}

async fn serve(w: &Workshop, attempt: PrintAttempt, reader: Arc<Reopen>) -> String {
    let base = with_archives(w, reader).await;
    let id = Uuid::from(attempt.target.machine);
    let job = Uuid::from(attempt.job);
    let channel = Uuid::from(attempt.binding.series.channel);
    format!(
        "{base}/api/printers/{id}/prints/{job}/archive?capability=temperature&channel={channel}"
    )
}

pub(super) async fn verified(w: &Workshop, placement: &Placement, run: &Run, opening: Observation) {
    let reader = prism3d::print_archives(
        w.owner.clone(),
        placement.objects.clone(),
        placement.grant.clone(),
        limits(),
    );
    let attempt = run.terminal.attempt;
    let url = serve(w, attempt, reader).await;
    let [warm, hot] = &run.samples;
    let request = common::client().get(&url).query(&[("to", hot.observed_at)]);
    let view = response(request, StatusCode::OK)
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(view["state"], "verified");
    assert_eq!(view["session_gaps"], json!([]));
    assert_eq!(view["from"], json!(attempt.started_at));
    let mut expected = Vec::new();
    if opening.observed_at == attempt.started_at {
        expected.push(
            json!({"at":opening.observed_at,"quality":"measured","value":42.0,"target":65.0}),
        );
    }
    expected.push(json!({"at":warm.observed_at,"quality":"measured","value":51.25,"target":65.0}));
    assert_eq!(view["observations"], json!(expected));
}

async fn response(request: RequestBuilder, status: StatusCode) -> reqwest::Response {
    let reply = request.send().await.unwrap();
    assert_eq!(reply.status(), status, "{}", reply.url());
    assert_eq!(reply.headers()["cache-control"], "private, no-store");
    reply
}

async fn read(url: &str) -> Value {
    response(common::client().get(url), StatusCode::OK)
        .await
        .json()
        .await
        .unwrap()
}

#[tokio::test]
async fn unfinished_evidence_has_no_readable_prefix_even_when_the_graph_exists() {
    let f = Fixture::new().await;
    let url = f.serve(f.reader(limits())).await;
    let archives = f.archives();
    assert_eq!(read(&url).await["state"], "not_saved");
    stage(&archives, &f.sealed).await;
    let pending = read(&url).await;
    assert_eq!(pending["state"], "pending");
    assert_eq!(pending.get("observations"), None);
    archives.finalize(ARCHIVE).await.unwrap();
    assert_eq!(read(&url).await["state"], "verified_partial");
    archives.expire(ARCHIVE).await.unwrap();
    assert_eq!(read(&url).await["state"], "expired");

    // A distinct valid Machines channel is not entitled to even the
    // tombstone of the original channel.
    let replacement = Uuid::new_v4();
    crate::machines_sql!(
        &f.w.db.pool,
        sqlx::query("update printer_history_bindings set channel=$1").bind(replacement),
        execute
    )
    .unwrap();
    let other = format!(
        "{}&channel={replacement}",
        url.split_once("&channel=").unwrap().0
    );
    assert_eq!(read(&other).await["state"], "not_saved");
    response(common::client().get(&url), StatusCode::NOT_FOUND).await;
}

#[tokio::test]
async fn a_half_open_slice_preserves_the_heater_target_and_clips_session_gaps() {
    let f = Fixture::new().await;
    f.finalize().await;
    let url = f.serve(f.reader(limits())).await;
    let [warm, hot] = &f.run.samples;
    let from = warm.observed_at;
    let to = hot.observed_at;
    let mut expected = f.expected();
    expected["from"] = json!(from);
    expected["to"] = json!(to);
    expected["observations"].as_array_mut().unwrap().pop();
    expected["session_gaps"][0]["from"] = json!(from);
    expected["session_gaps"][0]["to"] = json!(to);
    let request = common::client()
        .get(url)
        .query(&[("from", from), ("to", to)]);
    let actual = response(request, StatusCode::OK)
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(actual, expected);
}

#[tokio::test]
async fn the_caller_cannot_request_another_job_channel_prefix_or_object() {
    let f = Fixture::new().await;
    f.finalize().await;
    let url = f.serve(f.reader(limits())).await;
    let client = common::client();
    let terminal = f.run.terminal;
    let tick = TimeDelta::nanoseconds(1);
    for (name, bound) in [
        ("from", terminal.attempt.started_at - tick),
        ("to", terminal.ended_at + tick),
    ] {
        let refused = client.get(&url).query(&[(name, bound)]);
        response(refused, StatusCode::UNPROCESSABLE_ENTITY).await;
    }
    for key in ["object", "archive", "filename", "channel"] {
        response(
            client.get(&url).query(&[(key, ARCHIVE)]),
            StatusCode::BAD_REQUEST,
        )
        .await;
    }
    for selector in [
        Uuid::from(terminal.attempt.target.machine).to_string(),
        Uuid::from(terminal.attempt.job).to_string(),
        Uuid::from(terminal.attempt.binding.series.channel).to_string(),
    ] {
        response(
            client.get(url.replace(&selector, &Uuid::new_v4().to_string())),
            StatusCode::NOT_FOUND,
        )
        .await;
    }
    response(
        client.get(url.replace("temperature", "fan_speed")),
        StatusCode::NOT_FOUND,
    )
    .await;
}

#[tokio::test]
async fn neither_a_budget_refusal_nor_a_journal_failure_returns_a_prefix() {
    let f = Fixture::new().await;
    f.finalize().await;
    let small = ReadLimits {
        decoded_bytes: std::num::NonZeroU32::MIN,
        ..limits()
    };
    let limited = read(&f.serve(f.reader(small)).await).await;
    assert_eq!(limited["state"], "over_budget");
    assert_eq!(limited.get("observations"), None);
    let url = f.serve(f.reader(limits())).await;
    f.w.change_journal("alter table observation_archives rename to offline")
        .await;
    let missing = read(&url).await;
    assert_eq!(missing["state"], "unavailable");
    assert_eq!(missing.get("session_gaps"), None);
    f.w.change_journal("alter table offline rename to observation_archives")
        .await;
    assert_eq!(read(&url).await, f.expected());
}

#[tokio::test]
async fn revocation_after_verification_withholds_the_copy_and_denies_retries() {
    let f = Fixture::new().await;
    f.finalize().await;
    let host = f.w.db.host_pool.clone();
    let profile = common::add_profile(&host, "Retired reader").await;
    let cookie = common::profile_cookie(&host, common::test_provider().id, profile).await;
    let reader = f.reader(limits());
    let url = f.serve(Arc::new(move |request| {
        let host = host.clone();
        let copy = reader(request);
        Box::pin(async move {
            let result = copy.await?;
            sqlx::query("update profiles set suspended=true, access_version=access_version+1 where id=$1")
                .bind(profile).execute(&host).await.unwrap();
            Ok(result)
        })
    })).await;
    for session in [cookie.as_str(), cookie.as_str(), "unrelated=1"] {
        let request = common::client().get(&url).header("cookie", session);
        let denied = response(request, StatusCode::UNAUTHORIZED).await;
        assert!(denied.bytes().await.unwrap().is_empty());
    }
    assert_eq!(read(&url).await, f.expected());
}

#[tokio::test]
async fn the_reader_rejects_a_replacement_between_selection_and_opening_storage() {
    let f = Fixture::new().await;
    f.finalize().await;
    let pool = f.w.db.pool.clone();
    let reader = f.reader(limits());
    let url = f
        .serve(Arc::new(move |request| {
            let pool = pool.clone();
            let copy = reader(request);
            Box::pin(async move {
                crate::machines_sql!(
                    &pool,
                    sqlx::query("update printers set connection_revision=$1").bind(Uuid::new_v4()),
                    execute
                )
                .unwrap();
                copy.await
            })
        }))
        .await;
    response(common::client().get(&url), StatusCode::FORBIDDEN).await;
    response(common::client().get(url), StatusCode::NOT_FOUND).await;
}

#[tokio::test]
async fn changing_the_key_after_verification_withholds_the_result() {
    let f = Fixture::new().await;
    f.finalize().await;
    let pool = f.w.db.pool.clone();
    let reader = f.reader(limits());
    let url = f
        .serve(Arc::new(move |request| {
            let pool = pool.clone();
            let copy = reader(request);
            Box::pin(async move {
                let result = copy.await?;
                crate::machines_sql!(
                    &pool,
                    sqlx::query("update printer_history_bindings set browser_key='chamber'"),
                    execute
                )
                .unwrap();
                Ok(result)
            })
        }))
        .await;
    response(common::client().get(url), StatusCode::NOT_FOUND).await;
}

// Follow the browser's list → exact run → channel path. Knowing a recorder's
// internal IDs would not prove the archive was still reachable from History.
async fn from_history(base: &str, expected: &Value) -> String {
    let page = read(&format!("{base}/api/printers/prints?limit=25")).await;
    let [run] = page["prints"].as_array().unwrap().as_slice() else {
        panic!("expected one qualified run");
    };
    assert_eq!(run["job_id"], expected["job_id"]);
    assert_eq!(run["printer_id"], expected["printer_id"]);
    assert_eq!(run["outcome"], "interrupted");
    let printer = run["printer_id"].as_str().unwrap();
    let job = run["job_id"].as_str().unwrap();
    let path = format!("{base}/api/printers/{printer}/prints/{job}");
    let detail = read(&path).await;
    assert_eq!(detail["started_at"], expected["from"]);
    assert_eq!(detail["ended_at"], expected["to"]);
    let bed = &detail["channels"][0];
    assert_eq!(bed["id"], expected["channel"]);
    assert_eq!(bed["capability"], "temperature");
    let channel = bed["id"].as_str().unwrap();
    let query = format!("capability=temperature&channel={channel}");
    let graph = read(&format!("{path}/graph?{query}")).await;
    assert_eq!(graph["points"], json!([]));
    assert_eq!(graph["stats"], Value::Null);
    assert_eq!(graph["gaps"][0]["reason"], "expired");
    format!("{path}/archive?{query}")
}

#[tokio::test]
async fn the_same_recording_survives_pruning_a_tier_move_and_restarting_both_owners() {
    let mut f = Fixture::new().await;
    let reference = f.finalize().await;
    let url = f.serve(f.reader(limits())).await;
    let expected = f.expected();
    assert_eq!(read(&url).await, expected);
    let binding = f.run.terminal.attempt.binding;
    f.w.owner
        .expire_graph(binding.into(), GraphExpiry::Clear)
        .await
        .unwrap();
    f.move_to_cold(reference).await;
    let path = f.root.path().canonicalize().unwrap();
    let storage = registry(&path, f.database.as_ref()).await;
    f.placement = Placement::new(Arc::new(storage));
    f.w.restart().await;
    let base = with_archives(&f.w, f.reader(limits())).await;
    let url = from_history(&base, &expected).await;
    assert_eq!(read(&url).await, expected);
    f.w.app
        .state
        .printer
        .sessions()
        .stop(f.run.terminal.attempt.target.machine.into());
    // Only the new tier is authoritative. Do not fall back to the old
    // backing or return the graph if the current frame cannot be verified.
    let cold = path.join("cold");
    let offline = path.join("offline");
    tokio::fs::rename(&cold, &offline).await.unwrap();
    assert_eq!(read(&url).await["state"], "unavailable");
    tokio::fs::rename(offline, &cold).await.unwrap();
    assert_eq!(read(&url).await, expected);
    let file = std::fs::read_dir(cold)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.file_name().unwrap() != ".prism3d-storage")
        .unwrap();
    let mut damaged = tokio::fs::read(&file).await.unwrap();
    damaged[0] ^= 1;
    tokio::fs::write(&file, damaged).await.unwrap();
    let reply = read(&url).await;
    assert_eq!(reply["state"], "unavailable");
    assert_eq!(reply.get("observations"), None);
}
