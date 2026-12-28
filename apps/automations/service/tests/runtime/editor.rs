use super::*;
use automations_service::editor::respond;
use axum::{Json, body::to_bytes, http::StatusCode, response::IntoResponse};
use prism3d_contracts::automations_v1::editor::{
    Catalog, Choice, Choices, Draft, Reading, Request,
};
use serde_json::{Value, json};

#[path = "capacity.rs"]
mod capacity;

struct Installed;

fn choice<T>(value: T, label: &str) -> Choice<T> {
    Choice {
        value,
        label: label.into(),
        problem: None,
    }
}

impl Catalog for Installed {
    fn choices<'a>(&'a self, permission: &'a AdminHold) -> Operation<'a, Choices> {
        Box::pin(async move {
            assert_eq!(permission.profile(), Profile(id(16)));
            Ok(Choices {
                jobs: vec![choice(Machine(id(5)), "Atlas")],
                drying: vec![choice(Place(id(6)), "Dryer")],
                readings: vec![choice(
                    Reading {
                        binding: Binding(id(11)),
                        resource: Resource::Location(Place(id(6))),
                        metric: Metric::Watts,
                    },
                    "Meter",
                )],
                destinations: vec![choice(DESTINATION, "Workshop alerts")],
            })
        })
    }
}

async fn request(rules: &dyn Rules, caller: &Caller, body: Request, status: StatusCode) -> Value {
    let body = serde_json::from_value(json!(body)).unwrap();
    let response = respond(rules, &Installed, caller, Ok(Json(body)))
        .await
        .into_response();
    assert_eq!(response.status(), status);
    let bytes = to_bytes(response.into_body(), 65536).await.unwrap();
    if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    }
}

fn draft(rule: Rule) -> Draft {
    Draft {
        id: FIRST,
        name: "Completed".into(),
        expected: None,
        rule: Rule {
            mode: Mode::Disabled,
            ..rule
        },
    }
}

#[tokio::test]
async fn preview_uses_the_recorded_end_and_never_enables_saves_or_consumes() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        let admin = &site.admin;
        site.sample(0, Some(51.0)).await;
        site.sample(2, Some(0.0)).await;
        let end = event(50, Evidence::DryingCompleted);
        site.data().sessions.lock().unwrap().push(end);
        let body = || Request::Preview(draft(gated(DRYING)));
        let answer = request(&owner, admin, body(), StatusCode::OK).await;
        let evaluation: Evaluation = serde_json::from_value(answer["Preview"][0].clone()).unwrap();
        assert_eq!(evaluation.fact, end);
        assert_eq!(evaluation.decision, Decision::Notify);
        assert_eq!(
            evaluation.condition,
            Some(prism3d_contracts::automations_v1::ConditionResult::Passed(
                Fact {
                    at: at(0),
                    ..event(1, Evidence::Measured(51.0))
                }
            ))
        );
        assert_eq!(request(&owner, admin, body(), StatusCode::OK).await, answer);
        assert_eq!(owner.list(admin).await.unwrap(), []);
        assert_eq!(owner.reconcile().await, Ok(None));
        assert_eq!(site.mails(), []);
        site.data().policy.write().await.capture = Eligibility::Disabled;
        let refused = request(&owner, admin, body(), StatusCode::UNPROCESSABLE_ENTITY).await;
        assert_eq!(refused["code"], "CaptureDisabled");
    }
}

#[tokio::test]
async fn a_preview_of_a_saved_threshold_uses_a_disposable_interval() {
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    let admin = &site.admin;
    let saved = owner
        .save(admin, FIRST, None, rule(readings::watts(60)))
        .await
        .unwrap();
    site.sample(1, Some(65.0)).await;
    site.sample(61, Some(65.0)).await;
    let mut edit = draft(saved.rule);
    edit.expected = Some(saved.revision);
    let result = request(&owner, admin, Request::Preview(edit), StatusCode::OK).await;
    assert_eq!(result["Preview"][1]["decision"], "Notify");
    assert_eq!(owner.list(admin).await.unwrap(), [saved]);
    assert_eq!(owner.history(admin, FIRST).await.unwrap(), []);
    assert_eq!(site.mails(), []);
    owner.reconcile().await.unwrap();
    assert_eq!(site.mails().len(), 1);
}

#[tokio::test]
async fn deleting_a_settled_automation_removes_its_history_and_stops_it_across_restart() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        let admin = &site.admin;
        let create = Request::Save(draft(rule(JOB)));
        assert_eq!(
            request(&owner, admin, create, StatusCode::OK).await,
            "Changed"
        );
        let list = request(&owner, admin, Request::List, StatusCode::OK).await;
        assert_eq!(list["List"]["rules"][0]["name"], "Completed");
        let first = owner.list(admin).await.unwrap()[0];
        assert_eq!(first.rule.mode, Mode::Disabled);
        let enable = Request::SetMode {
            id: FIRST,
            expected: first.revision,
            mode: Mode::Enabled,
        };
        assert_eq!(
            request(&owner, admin, enable, StatusCode::OK).await,
            "Changed"
        );
        let active = owner.list(admin).await.unwrap()[0];
        let delete = |expected| Request::Delete {
            id: FIRST,
            expected,
        };
        let stale = request(&owner, admin, delete(first.revision), StatusCode::CONFLICT).await;
        assert_eq!(stale["code"], "Conflict");
        site.job(event(30, Evidence::Job(Outcome::Finished)));
        owner.reconcile().await.unwrap();
        assert_eq!(site.mails().len(), 1);
        let history = request(&owner, admin, Request::History, StatusCode::OK).await;
        assert_eq!(
            history["History"][0]["Visible"]["run"]["delivery"]["outcome"],
            "Delivered"
        );
        site.data().policy.write().await.hidden = Some(JOB);
        let hidden = request(&owner, admin, Request::History, StatusCode::OK).await;
        assert_eq!(hidden, json!({"History":["Restricted"]}));
        site.data().policy.write().await.hidden = None;
        let deleted = request(&owner, admin, delete(active.revision), StatusCode::OK).await;
        assert_eq!(deleted, "Changed");
        drop(owner);
        let owner = site.open().await;
        site.job(event(31, Evidence::Job(Outcome::Finished)));
        owner.reconcile().await.unwrap();
        assert_eq!(site.mails().len(), 1);
        assert_eq!(owner.list(admin).await.unwrap(), []);
        assert_eq!(
            owner
                .save(admin, FIRST, Some(active.revision), rule(JOB))
                .await,
            Err(Error::Conflict)
        );
        let history = request(&owner, admin, Request::History, StatusCode::OK).await;
        assert_eq!(history, json!({"History":[]}));
        assert_eq!(owner.history(admin, FIRST).await, Err(Error::Conflict));
    }
}

struct Delivered(ActionId);

impl automations_service::ports::Receipts for Delivered {
    fn receipt(
        &self,
        action: ActionId,
        destination: Destination,
    ) -> Operation<'_, Option<OutcomeOfDelivery>> {
        assert_eq!((action, destination), (self.0, DESTINATION));
        Box::pin(async { Ok(Some(OutcomeOfDelivery::Delivered)) })
    }
}

#[tokio::test]
async fn uncertain_delete_pins_only_private_reconciliation_and_settlement_does_not_resurrect() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        let admin = &site.admin;
        let active = owner.save(admin, FIRST, None, rule(JOB)).await.unwrap();
        site.data().policy.write().await.outcome = Reply::Uncertain;
        site.job(event(30, Evidence::Job(Outcome::Finished)));
        owner.reconcile().await.unwrap();
        let delivery = site.mails();
        assert_eq!(delivery.len(), 1);
        let delete = Request::Delete {
            id: FIRST,
            expected: active.revision,
        };
        assert_eq!(
            request(&owner, admin, delete, StatusCode::OK).await,
            "Changed"
        );
        drop(owner);
        let mut owner = site.open().await;
        assert_eq!(owner.list(admin).await.unwrap(), []);
        assert_eq!(owner.history(admin, FIRST).await, Err(Error::Conflict));
        assert_eq!(owner.preview(admin, FIRST).await, Err(Error::Conflict));
        assert_eq!(
            owner.save(admin, FIRST, None, rule(JOB)).await,
            Err(Error::Conflict)
        );
        let ledger = Delivered(delivery[0].0);
        assert_eq!(
            owner
                .reconcile_receipts(&ledger, None)
                .await
                .unwrap()
                .settled,
            1
        );
        assert_eq!(
            owner
                .reconcile_receipts(&ledger, None)
                .await
                .unwrap()
                .settled,
            0
        );
        assert_eq!(owner.list(admin).await.unwrap(), []);
        assert_eq!(owner.history(admin, FIRST).await, Err(Error::Conflict));
        site.job(event(31, Evidence::Job(Outcome::Finished)));
        owner.reconcile().await.unwrap();
        assert_eq!(site.mails(), delivery);
        assert_eq!(site.db.counts().await, (0, 0, 0, 0));
        assert_eq!(
            owner.save(admin, FIRST, None, rule(JOB)).await,
            Err(Error::Conflict)
        );
    }
}

#[tokio::test]
async fn rejects_non_admin_missing_capability_invalid_name_or_direct_enable() {
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    for action in [
        Request::List,
        Request::History,
        Request::Save(draft(rule(JOB))),
    ] {
        assert_eq!(
            request(&owner, &site.member, action, StatusCode::FORBIDDEN).await,
            Value::Null
        );
    }
    let mut wrong = draft(rule(JOB));
    wrong.rule.notify.revision = DestinationRevision(id(52));
    let mut empty = draft(rule(JOB));
    empty.name.clear();
    let mut enabled = draft(rule(JOB));
    enabled.rule.mode = Mode::Enabled;
    for (value, code) in [(wrong, "Missing"), (empty, "Invalid"), (enabled, "Invalid")] {
        let result = request(
            &owner,
            &site.admin,
            Request::Save(value),
            StatusCode::UNPROCESSABLE_ENTITY,
        )
        .await;
        assert_eq!(result["code"], code);
    }
    assert_eq!(owner.list(&site.admin).await.unwrap(), []);
}

struct Unusable(Problem);

impl Catalog for Unusable {
    fn choices<'a>(&'a self, permission: &'a AdminHold) -> Operation<'a, Choices> {
        Box::pin(async move {
            let mut choices = Installed.choices(permission).await?;
            choices.readings[0].problem = Some(self.0);
            Ok(choices)
        })
    }
}

#[tokio::test]
async fn disabled_save_rechecks_exact_condition_authority_even_after_successful_validation() {
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    let admin = &site.admin;
    let value = || draft(gated(DRYING));
    let valid = request(&owner, admin, Request::Validate(value()), StatusCode::OK).await;
    assert_eq!(valid, "Valid");
    for (reason, code) in [
        (Problem::Insufficient, "Insufficient"),
        (Problem::Gap, "Gap"),
        (Problem::Revoked, "Revoked"),
        (Problem::JournalFull, "JournalFull"),
    ] {
        let request = Ok(Json(Request::Save(value())));
        let reply = respond(&owner, &Unusable(reason), admin, request)
            .await
            .into_response();
        assert_eq!(reply.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let body: Value =
            serde_json::from_slice(&to_bytes(reply.into_body(), 512).await.unwrap()).unwrap();
        assert_eq!(body["code"], code);
    }
    let mut replaced = value();
    replaced.rule.condition.as_mut().unwrap().binding = Binding(id(55));
    let refusal = request(
        &owner,
        admin,
        Request::Save(replaced),
        StatusCode::UNPROCESSABLE_ENTITY,
    )
    .await;
    assert_eq!(refusal["code"], "Missing");
    assert_eq!(owner.list(admin).await.unwrap(), []);
}

#[tokio::test]
async fn delete_cancels_a_pending_deadline_even_during_input_outage() {
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    let admin = &site.admin;
    let saved = owner
        .save(admin, FIRST, None, rule(readings::watts(60)))
        .await
        .unwrap();
    site.sample(1, Some(55.)).await;
    assert_eq!(owner.reconcile().await, Ok(Some(at(61))));
    site.data().policy.write().await.outage = Some(FIRST);
    let mut edit = draft(saved.rule);
    edit.expected = Some(saved.revision);
    request(
        &owner,
        admin,
        Request::Preview(edit),
        StatusCode::SERVICE_UNAVAILABLE,
    )
    .await;
    let delete = Request::Delete {
        id: FIRST,
        expected: saved.revision,
    };
    assert_eq!(
        request(&owner, admin, delete, StatusCode::OK).await,
        "Changed"
    );
    site.data().policy.write().await.outage = None;
    site.sample(61, Some(55.)).await;
    assert_eq!(owner.reconcile().await, Ok(None));
    assert_eq!(owner.list(admin).await.unwrap(), []);
    assert_eq!(site.mails(), []);
}

#[tokio::test]
async fn disabling_and_renaming_keep_history_even_if_an_unrelated_rule_is_hidden() {
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    let admin = &site.admin;
    let active = owner.save(admin, FIRST, None, rule(JOB)).await.unwrap();
    owner.save(admin, SECOND, None, rule(DRYING)).await.unwrap();
    site.job(event(75, Evidence::Job(Outcome::Finished)));
    owner.reconcile().await.unwrap();
    let runs = owner.history(admin, FIRST).await.unwrap();
    assert_eq!(runs.len(), 1);
    site.data().policy.write().await.hidden = Some(DRYING);
    let visible = request(&owner, admin, Request::List, StatusCode::OK).await;
    assert_eq!(
        visible["List"]["rules"],
        json!([{"name":"","status": active}])
    );
    let history = request(&owner, admin, Request::History, StatusCode::OK).await;
    assert_eq!(
        history["History"][0]["Visible"]["run"]["revision"],
        json!(active.revision)
    );
    let disable = Request::SetMode {
        id: FIRST,
        expected: active.revision,
        mode: Mode::Disabled,
    };
    assert_eq!(
        request(&owner, admin, disable, StatusCode::OK).await,
        "Changed"
    );
    site.data().policy.write().await.hidden = None;
    let disabled = owner.list(admin).await.unwrap()[0];
    assert_eq!(disabled.rule.mode, Mode::Disabled);
    let mut modified = draft(disabled.rule);
    modified.expected = Some(disabled.revision);
    modified.name = "Renamed".into();
    assert_eq!(
        request(&owner, admin, Request::Save(modified), StatusCode::OK).await,
        "Changed"
    );
    let list = request(&owner, admin, Request::List, StatusCode::OK).await;
    assert_eq!(list["List"]["rules"][0]["name"], "Renamed");
    assert_eq!(owner.history(admin, FIRST).await.unwrap(), runs);
}

#[tokio::test]
async fn recovery_admits_read_only_drafts_but_not_writes_or_execution() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        let admin = &site.admin;
        let saved = owner.save(admin, FIRST, None, rule(JOB)).await.unwrap();
        let value = || Draft {
            expected: Some(saved.revision),
            ..draft(saved.rule)
        };
        site.job(event(89, Evidence::Job(Outcome::Finished)));
        site.data().deployment.write().await.1 = Admission::Recovery;
        assert_eq!(
            request(&owner, admin, Request::Validate(value()), StatusCode::OK).await,
            "Valid"
        );
        let result = request(&owner, admin, Request::Preview(value()), StatusCode::OK).await;
        assert_eq!(result["Preview"][0]["decision"], "Notify");
        for action in [
            Request::Save(value()),
            Request::Delete {
                id: FIRST,
                expected: saved.revision,
            },
            Request::SetMode {
                id: FIRST,
                expected: saved.revision,
                mode: Mode::Disabled,
            },
        ] {
            let blocked = request(&owner, admin, action, StatusCode::UNPROCESSABLE_ENTITY).await;
            assert_eq!(blocked["code"], "Gap");
        }
        assert_eq!(owner.reconcile().await, Err(Problem::Gap.into()));
        assert_eq!(owner.list(admin).await.unwrap(), [saved]);
        assert_eq!(owner.history(admin, FIRST).await.unwrap(), []);
        assert_eq!(site.mails(), []);
    }
}

#[tokio::test]
async fn a_retired_detector_id_cannot_be_reused_even_after_snapshot_restore() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        let admin = &site.admin;
        let reading = rule(readings::watts(0));
        let saved = owner.save(admin, FIRST, None, reading).await.unwrap();
        let delete = Request::Delete {
            id: FIRST,
            expected: saved.revision,
        };
        assert_eq!(
            request(&owner, admin, delete, StatusCode::OK).await,
            "Changed"
        );
        assert_eq!(site.db.counts().await, (0, 0, 0, 0));
        let image = images::image(&site, &owner, 950).await;
        drop(owner);
        let copy = images::copy(&site, image).await;
        *site.data().deployment.write().await = (recovered(), Admission::Live);
        let restored = copy.open(&site.host, recovered()).await.unwrap();
        assert_eq!(
            restored.save(admin, FIRST, None, reading).await,
            Err(Error::Conflict)
        );
        for action in [
            Request::Preview(draft(reading)),
            Request::Save(draft(reading)),
        ] {
            let refusal = request(&restored, admin, action, StatusCode::CONFLICT).await;
            assert_eq!(refusal["code"], "Conflict");
        }
        assert_eq!(restored.list(admin).await.unwrap(), []);
        assert_eq!(restored.history(admin, FIRST).await, Err(Error::Conflict));
    }
}

#[tokio::test]
async fn a_fresh_preview_uses_the_retained_suffix_but_a_worker_cannot_skip_an_expired_cursor() {
    use sqlx::ConnectOptions;
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    let admin = &site.admin;
    let reading = rule(readings::watts(1));
    let saved = owner.save(admin, FIRST, None, reading).await.unwrap();
    for second in 1..=6 {
        site.sample(second, Some(60.)).await;
    }
    let mut conn = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(site.root.path().join("observations.db"))
        .connect()
        .await
        .unwrap();
    sqlx::query("UPDATE observation_series SET replay_floor=4 WHERE tail=6")
        .execute(&mut conn)
        .await
        .unwrap();
    let action = Request::Preview(Draft {
        expected: Some(saved.revision),
        ..draft(reading)
    });
    let result = request(&owner, admin, action, StatusCode::OK).await;
    let page: Vec<Evaluation> = serde_json::from_value(result["Preview"].clone()).unwrap();
    assert_eq!(page.len(), 2);
    assert_eq!(page[0].fact.at, at(5));
    assert_eq!(page[1].since, Some(at(5)));
    assert_eq!(page[1].decision, Decision::Notify);
    assert_eq!(owner.preview(admin, FIRST).await, Err(Problem::Gap.into()));
    owner.reconcile().await.unwrap();
    assert_eq!(
        owner.list(admin).await.unwrap()[0].problem,
        Some(Problem::Gap)
    );
    assert_eq!(site.mails(), []);
}
