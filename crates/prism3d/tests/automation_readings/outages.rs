//! A saved reference is not a live input. Reopen the same populated
//! database without one registration; never substitute another feed.

use super::*;

async fn populated(site: &Site, release: &Installation) -> (Status, Status) {
    let runtime = site.open(release).await;
    let api = runtime.rules();
    let admin = &site.workshop.admin;
    let jobs = api.save(admin, JOB, None, job()).await.unwrap();
    let sessions = api.save(admin, DRYING, None, drying()).await.unwrap();
    site.finish_job().await;
    site.finish_drying().await;
    (jobs, sessions)
}

async fn check_outage(site: &Site, runtime: Runtime, unavailable: Status, working: Status) {
    let w = &site.workshop;
    let api = runtime.rules();
    let id = unavailable.id;
    let expected = Some(unavailable.revision);
    let outage = Error::Dependency(Problem::Unavailable);
    let mut expected_list = [unavailable, working];
    expected_list.sort_by_key(|s| s.id.0);
    assert_eq!(api.list(&w.other).await.unwrap(), expected_list);
    assert_eq!(api.preview(&w.other, id).await, Err(outage));
    assert_eq!(
        api.save(&w.other, id, expected, unavailable.rule).await,
        Err(outage)
    );
    let preview = api.preview(&w.other, working.id).await.unwrap();
    assert_eq!(preview.len(), 1);
    runtime.reconcile().await.unwrap();
    assert_eq!(w.sent(), [preview[0].fact]);
    let statuses = api.list(&w.other).await.unwrap();
    assert_eq!(
        statuses.iter().find(|s| s.id == id).unwrap().problem,
        Some(Problem::Unavailable)
    );
    assert_eq!(api.history(&w.other, id).await.unwrap(), []);
    let disabled = Rule {
        mode: Mode::Disabled,
        ..unavailable.rule
    };
    let saved = api.save(&w.other, id, expected, disabled).await.unwrap();
    assert_eq!(saved.rule, disabled);
    drop(runtime);
    check_disabled_after_recovery(site, id, preview[0].fact).await;
}

async fn check_disabled_after_recovery(site: &Site, id: RuleId, delivered: Fact) {
    let w = &site.workshop;
    let restored = site
        .open(&Installation::new(ReleaseProduct::Workshop))
        .await;
    restored.reconcile().await.unwrap();
    assert_eq!(w.sent(), [delivered]);
    assert_eq!(restored.rules().history(&w.other, id).await.unwrap(), []);
}

#[tokio::test]
async fn machines_outage_does_not_block_drying_or_disabling_an_authorized_job() {
    let site = Site::new().await;
    let release = Installation::new(ReleaseProduct::Workshop);
    let (jobs, sessions) = populated(&site, &release).await;
    let runtime = site
        .open_with(&release, |config| config.machines = None)
        .await;
    check_outage(&site, runtime, jobs, sessions).await;
}

#[tokio::test]
async fn filament_outage_does_not_block_jobs_or_disabling_an_authorized_dryer() {
    let site = Site::new().await;
    let release = Installation::new(ReleaseProduct::Workshop);
    let (jobs, sessions) = populated(&site, &release).await;
    let runtime = site
        .open_with(&release, |config| config.filament = None)
        .await;
    check_outage(&site, runtime, sessions, jobs).await;
}

#[tokio::test]
async fn an_outage_never_authorizes_a_hidden_reference_or_an_invalid_resource() {
    let site = Site::new().await;
    let w = &site.workshop;
    let release = Installation::new(ReleaseProduct::Workshop);
    let (jobs, _) = populated(&site, &release).await;
    let runtime = site
        .open_with(&release, |config| {
            config.machines = None;
            config.filament = None;
        })
        .await;
    let api = runtime.rules();
    for trigger in [
        Trigger::Job {
            machine: Machine(Uuid::nil()),
            outcome: None,
        },
        Trigger::DryingCompleted {
            place: Place(Uuid::nil()),
        },
    ] {
        let invalid = Rule {
            trigger,
            mode: Mode::Disabled,
            ..job()
        };
        assert_eq!(
            api.save(&w.admin, RULE, None, invalid).await,
            Err(Problem::Revoked.into())
        );
    }
    site.delivery.target.write().await.hide_jobs = true;
    let disabled = Rule {
        mode: Mode::Disabled,
        ..job()
    };
    assert_eq!(api.list(&w.other).await, Err(Error::Forbidden));
    assert_eq!(api.history(&w.other, JOB).await, Err(Error::Forbidden));
    assert_eq!(api.preview(&w.other, JOB).await, Err(Error::Forbidden));
    assert_eq!(
        api.save(&w.other, JOB, Some(jobs.revision), disabled).await,
        Err(Error::Forbidden)
    );
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn a_saved_reading_is_visible_during_an_inventory_outage_but_not_in_printers() {
    let site = Site::new().await;
    let w = &site.workshop;
    let release = Installation::new(ReleaseProduct::Workshop);
    let runtime = site.open(&release).await;
    let saved = runtime
        .rules()
        .save(&w.admin, RULE, None, rule(0))
        .await
        .unwrap();
    w.sample(1, Some(66.)).await;
    runtime.reconcile().await.unwrap();
    drop(runtime);

    let printers = site
        .open(&Installation::new(ReleaseProduct::Printers))
        .await;
    assert_eq!(printers.rules().list(&w.other).await, Ok(vec![]));
    assert_eq!(
        printers.rules().history(&w.other, RULE).await,
        Err(Problem::Missing.into())
    );
    drop(printers);

    let offline = site
        .open_with(&release, |config| config.filament = None)
        .await;
    let api = offline.rules();
    let runs = api.history(&w.other, RULE).await.unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].evaluation.fact.id, FactId(id(1001)));
    assert_eq!(
        api.preview(&w.other, RULE).await,
        Err(Problem::Unavailable.into())
    );
    let disabled = Rule {
        mode: Mode::Disabled,
        ..saved.rule
    };
    assert_eq!(
        api.save(&w.other, RULE, Some(saved.revision), disabled)
            .await
            .unwrap()
            .rule,
        disabled
    );
    assert_eq!(w.sent(), [runs[0].evaluation.fact]);
}

#[tokio::test]
async fn a_product_without_the_domain_lists_only_its_own_rules() {
    let site = Site::new().await;
    let (jobs, sessions) = populated(&site, &Installation::new(ReleaseProduct::Workshop)).await;
    for (product, absent, present) in [
        (ReleaseProduct::Printers, sessions, jobs),
        (ReleaseProduct::Filament, jobs, sessions),
    ] {
        let runtime = site.open(&Installation::new(product)).await;
        let api = runtime.rules();
        let admin = &site.workshop.admin;
        assert_eq!(api.list(admin).await, Ok(vec![present]));
        let missing = Error::Dependency(Problem::Missing);
        assert_eq!(api.preview(admin, absent.id).await, Err(missing));
        assert_eq!(api.history(admin, absent.id).await, Err(missing));
        let disabled = Rule {
            mode: Mode::Disabled,
            ..absent.rule
        };
        assert_eq!(
            api.save(admin, absent.id, Some(absent.revision), disabled)
                .await,
            Err(missing)
        );
    }
}
