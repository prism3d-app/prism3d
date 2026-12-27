use super::*;
use prism3d_contracts::{
    automations_v1::{
        Destination, DestinationId, DestinationRevision, Error, Machine, Mode, Problem, Revision,
        Rule, RuleId, Status, Trigger,
    },
    host::automation_access_v1::{self, Grant, Permissions, Profile},
    snapshots_v1::History,
};
use prism3d_host::LocalAutomationPermissions;

fn history() -> History {
    History {
        installation: Uuid::from_u128(10).into(),
        timeline: Uuid::from_u128(11).into(),
    }
}

fn bind(identity: &LocalIdentity, history: History) -> (Grant, LocalAutomationPermissions) {
    let (grant, verifier) = automation_access_v1::bind();
    (
        grant,
        LocalAutomationPermissions::new(identity.clone(), verifier, history).unwrap(),
    )
}

fn status() -> Status {
    Status {
        id: RuleId(Uuid::from_u128(12)),
        revision: Revision(Uuid::from_u128(13)),
        problem: None,
        deadline: None,
        rule: Rule {
            trigger: Trigger::Job {
                machine: Machine(PRINTER),
                outcome: None,
            },
            mode: Mode::Enabled,
            notify: Destination {
                id: DestinationId(Uuid::from_u128(14)),
                revision: DestinationRevision(Uuid::from_u128(15)),
            },
        },
    }
}

#[tokio::test]
async fn only_a_current_admin_of_the_registered_audience_can_enable_rules() {
    let db = database().await;
    member(&db.pool, &[]).await;
    let local = host(&db.pool).await;
    let identity = LocalIdentity::new(local.clone());
    let (grant, port) = bind(&identity, history());
    let (foreign, _) = automation_access_v1::bind();
    let guest = identity.verified_guest().await.unwrap().unwrap();
    let headers = session_headers(Way::Passkey(PASSKEY), VERSION);
    let member = verified_caller(&identity, &headers).await;
    for caller in [&guest, &member] {
        assert_eq!(
            port.administer(&grant, caller).await.err(),
            Some(Error::Forbidden)
        );
    }
    fixture_query!(execute, &db.pool,
        "update profiles set workshop_role='admin', printer_ids=null, access_version=$1 where id=$2",
        VERSION + 1, PROFILE).unwrap();
    let headers = session_headers(Way::Passkey(PASSKEY), VERSION + 1);
    let other = verified_caller(&LocalIdentity::new(local), &headers).await;
    let admin = verified_caller(&identity, &headers).await;
    for caller in [&member, &other] {
        assert_eq!(
            port.administer(&grant, caller).await.err(),
            Some(Error::Forbidden)
        );
    }
    assert_eq!(
        port.administer(&foreign, &admin).await.err(),
        Some(Error::Forbidden)
    );
    assert_eq!(
        port.administer(&grant, &admin).await.unwrap().profile(),
        Profile(PROFILE)
    );
    fixture_query!(execute, &db.pool, "delete from passkeys").unwrap();
    assert_eq!(
        port.administer(&grant, &admin).await.err(),
        Some(Error::Forbidden)
    );
}

#[tokio::test]
async fn a_missing_suspended_or_demoted_profile_cannot_supply_a_background_grant() {
    let db = database().await;
    let identity = administrator(&db.pool).await;
    let (grant, port) = bind(&identity, history());
    let state = status();
    let caller = verified_caller(&identity, &session_headers(Way::Passkey(PASSKEY), VERSION)).await;
    let saved = port
        .administer(&grant, &caller)
        .await
        .unwrap()
        .record(state.id, state.revision);
    let check = || port.background(&grant, state, saved);
    // Keep the counter unchanged to prove each predicate independently.
    fixture_query!(execute, &db.pool, "update profiles set suspended=true").unwrap();
    assert_eq!(check().await.err(), Some(Error::Forbidden));
    fixture_query!(
        execute,
        &db.pool,
        "update profiles set suspended=false, workshop_role='member'"
    )
    .unwrap();
    assert_eq!(check().await.err(), Some(Error::Forbidden));
    fixture_query!(execute, &db.pool, "delete from profiles").unwrap();
    assert_eq!(check().await.err(), Some(Error::Forbidden));
}

#[tokio::test]
async fn a_nearly_expired_session_cannot_reserve_a_rule_edit() {
    use prism3d_identity::{cookie::Session, cookie_headers::SESSION_COOKIE};
    let db = database().await;
    let identity = administrator(&db.pool).await;
    let (grant, port) = bind(&identity, history());
    let session = Session {
        way: Way::Passkey(PASSKEY),
        profile_id: PROFILE,
        version: VERSION,
        exp: u64::try_from(chrono::Utc::now().timestamp()).unwrap() + 30,
    };
    let cookie = session.sealed(&support::config().session_key);
    let mut headers = HeaderMap::new();
    headers.insert(
        axum::http::header::COOKIE,
        format!("{SESSION_COOKIE}={cookie}").parse().unwrap(),
    );
    let caller = verified_caller(&identity, &headers).await;
    assert_eq!(
        port.administer(&grant, &caller).await.err(),
        Some(Error::Forbidden)
    );
}

#[tokio::test]
async fn restart_uses_the_exact_enablement_never_a_browser_session_or_another_history() {
    let db = database().await;
    let identity = administrator(&db.pool).await;
    let (old, port) = bind(&identity, history());
    let state = status();
    let caller = verified_caller(&identity, &session_headers(Way::Passkey(PASSKEY), VERSION)).await;
    let saved = port
        .administer(&old, &caller)
        .await
        .unwrap()
        .record(state.id, state.revision);
    drop(caller);
    drop(port);
    let restarted = LocalIdentity::new(host(&db.pool).await);
    let (grant, port) = bind(&restarted, history());
    assert_eq!(
        port.background(&old, state, saved).await.err(),
        Some(Error::Forbidden)
    );
    let held = port.background(&grant, state, saved).await.unwrap();
    assert_eq!(held.profile(), Profile(PROFILE));
    assert_eq!(held.status(), state);
    drop(held);
    let mut disabled = state;
    disabled.rule.mode = Mode::Disabled;
    for changed in [
        disabled,
        Status {
            id: RuleId(Uuid::from_u128(32)),
            ..state
        },
        Status {
            revision: Revision(Uuid::from_u128(33)),
            ..state
        },
    ] {
        assert_eq!(
            port.background(&grant, changed, saved).await.err(),
            Some(Error::Forbidden)
        );
    }
    for changed in [
        History {
            timeline: Uuid::from_u128(34).into(),
            ..history()
        },
        History {
            installation: Uuid::from_u128(35).into(),
            ..history()
        },
    ] {
        let (replacement, other) = bind(&restarted, changed);
        assert_eq!(
            other.background(&replacement, state, saved).await.err(),
            Some(Error::Forbidden)
        );
    }
    let (_, verifier) = automation_access_v1::bind();
    let missing = History {
        timeline: Uuid::nil().into(),
        ..history()
    };
    assert_eq!(
        LocalAutomationPermissions::new(restarted, verifier, missing).err(),
        Some(Problem::Gap.into())
    );
    close(&db.pool).await;
    assert_eq!(
        port.background(&grant, state, saved).await.err(),
        Some(Problem::Unavailable.into())
    );
}

#[tokio::test]
async fn grant_changes_wait_for_delivery_without_reserving_the_host_writer() {
    let db = database().await;
    let local = host(&db.pool).await;
    member(&db.pool, &[]).await;
    fixture_query!(
        execute,
        &db.pool,
        "update profiles set workshop_role='admin', printer_ids=null"
    )
    .unwrap();
    let identity = LocalIdentity::new(local.clone());
    let (grant, port) = bind(&identity, history());
    let state = status();
    let headers = session_headers(Way::Passkey(PASSKEY), VERSION);
    let caller = verified_caller(&identity, &headers).await;
    let saved = port
        .administer(&grant, &caller)
        .await
        .unwrap()
        .record(state.id, state.revision);
    let hold = port.background(&grant, state, saved).await.unwrap();
    let change = permissions::change(
        &local,
        &headers,
        PROFILE,
        VERSION,
        permissions::Grant::Admin,
    );
    tokio::pin!(change);
    // Re-granting the same role still retires the enabling revision.
    assert!(
        tokio::time::timeout(Duration::from_millis(150), &mut change)
            .await
            .is_err()
    );
    let receipt = tokio::time::timeout(Duration::from_secs(2), db.pool.begin())
        .await
        .expect("the delivery ledger can acquire its writer")
        .unwrap();
    receipt.commit().await.unwrap();
    drop(hold);
    change.await.unwrap();
    assert_eq!(
        port.background(&grant, state, saved).await.err(),
        Some(Error::Forbidden)
    );
    assert_eq!(
        port.administer(&grant, &caller).await.err(),
        Some(Error::Forbidden)
    );
    let current = verified_caller(
        &identity,
        &session_headers(Way::Passkey(PASSKEY), VERSION + 1),
    )
    .await;
    let renewed = port
        .administer(&grant, &current)
        .await
        .unwrap()
        .record(state.id, state.revision);
    assert_eq!(
        port.background(&grant, state, renewed)
            .await
            .unwrap()
            .status(),
        state
    );
}
