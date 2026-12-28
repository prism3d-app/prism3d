use super::*;
use slicer_service::{Lookup, OpenPlate, model::FileId};

fn layer(value: &str) -> Settings {
    let mut values = profiles();
    values.overrides.insert("layer_height".into(), value.into());
    Settings::PrusaSlicer(values)
}

fn saved(revision: u128) -> Source {
    Source::Library {
        project: ProjectId(id(7)),
        file: FileId(id(10)),
        revision: RevisionId(id(revision)),
    }
}

fn two_tools(tool: &Arc<Tool>) -> Engines {
    let mut tools = engines(tool);
    tools.insert(Server::OrcaSlicer, tool.clone());
    tools
}

async fn slice_for(
    f: &mut Fixture,
    number: u128,
    printer: Printer,
    server: Server,
    settings: Settings,
) {
    let plan = Request {
        id: JobId(id(number)),
        printer,
        choice: Some(server),
        settings,
        ..request()
    };
    f.jobs
        .submit(&f.user, plan, uploads(&[FIRST]))
        .await
        .unwrap();
    assert!(f.worker.step().await.unwrap());
}

#[tokio::test]
async fn only_the_same_printer_selection_displaces_a_plate_even_when_the_slicer_changes() {
    for pg in [false, true] {
        let mut f = Fixture::with_tools(pg, two_tools).await;
        let first = Printer {
            connected: Some(PrinterId(id(100))),
            ..request().printer
        };
        let second = Printer {
            connected: Some(PrinterId(id(101))),
            ..first.clone()
        };
        let mut other_nozzle = first.clone();
        other_nozzle.target.nozzle_microns = 600.try_into().unwrap();
        let mut other_model = request().printer;
        other_model.target.model = "MK4S".into();
        for (number, printer) in [
            (1, first.clone()),
            (2, second),
            (3, other_nozzle),
            (4, other_model),
            (5, request().printer),
        ] {
            slice_for(&mut f, number, printer, Server::PrusaSlicer, layer("0.2")).await;
        }
        assert_eq!(f.db.plate_count().await, 5);
        slice_for(
            &mut f,
            6,
            first,
            Server::OrcaSlicer,
            Settings::OrcaSlicer(profiles()),
        )
        .await;
        assert_eq!(f.db.plate_count().await, 5);
        assert!(matches!(
            f.jobs.download(&f.user, JobId(id(1)), FIRST).await,
            Err(Error::Missing)
        ));
        for number in 2..6 {
            assert_eq!(
                f.jobs
                    .download(&f.user, JobId(id(number)), FIRST)
                    .await
                    .unwrap()
                    .content()
                    .await,
                b"\x04*0.2"
            );
        }
        assert_eq!(
            f.jobs
                .download(&f.user, JobId(id(6)), FIRST)
                .await
                .unwrap()
                .content()
                .await,
            vec![4, 42]
        );
    }
}

#[tokio::test]
async fn a_revision_save_keeps_the_slice_only_for_unchanged_plates_and_settings() {
    let mut f = Fixture::new(false).await;
    let mut plates = uploads(&[FIRST, SECOND]);
    plates[1].settings = Some(layer("0.16"));
    let request = Request {
        settings: layer("0.20"),
        ..request()
    };
    f.jobs
        .submit(&f.user, request.clone(), plates)
        .await
        .unwrap();
    f.worker.step().await.unwrap();
    f.worker.step().await.unwrap();
    let mut reopened = f.jobs.for_file(&f.user, saved(44)).await.unwrap();
    assert_eq!(reopened.len(), 1);
    let job = reopened.remove(0);
    let mut lookup = Lookup {
        source: saved(44),
        server: Server::PrusaSlicer,
        printer: request.printer,
        plates: vec![
            OpenPlate {
                id: FIRST,
                checksum: job.plates[0].checksum,
                settings_digest: job.plates[0].settings_digest,
            },
            OpenPlate {
                id: SECOND,
                checksum: job.plates[1].checksum,
                settings_digest: job.plates[1].settings_digest,
            },
        ],
    };
    assert_eq!(job.request.source, FILE);
    assert_eq!(lookup.current(&job), vec![FIRST, SECOND]);
    assert_eq!(
        f.jobs
            .download(&f.user, JOB, FIRST)
            .await
            .unwrap()
            .content()
            .await,
        b"\x04*0.20"
    );
    assert_eq!(
        f.jobs
            .download(&f.user, JOB, SECOND)
            .await
            .unwrap()
            .content()
            .await,
        b"\x05*0.16"
    );
    lookup.plates[0].settings_digest = job.plates[1].settings_digest;
    assert_eq!(lookup.current(&job), vec![SECOND]);
    lookup.plates[1].checksum = job.plates[0].checksum;
    assert!(lookup.current(&job).is_empty());
    lookup.server = Server::BambuStudio;
    lookup.plates[0].settings_digest = job.plates[0].settings_digest;
    assert!(lookup.current(&job).is_empty());
}

#[tokio::test]
async fn successful_reslices_free_only_the_submitters_previous_plate_and_not_on_failure() {
    for pg in [false, true] {
        let mut f = Fixture::new(pg).await;
        f.submit(&[FIRST, SECOND]).await;
        f.worker.step().await.unwrap();
        f.worker.step().await.unwrap();
        let mut other = request();
        other.id = JobId(id(12));
        f.jobs
            .submit(&f.admin, other, uploads(&[FIRST]))
            .await
            .unwrap();
        f.worker.step().await.unwrap();
        let mut next = request();
        next.id = JobId(id(13));
        next.source = saved(36);
        next.settings = layer("0.16");
        let queued = f
            .jobs
            .submit(&f.user, next, uploads(&[FIRST]))
            .await
            .unwrap();
        f.tool.mode.store(2, SeqCst);
        f.worker.step().await.unwrap();
        assert_eq!(
            f.jobs
                .download(&f.user, JOB, FIRST)
                .await
                .unwrap()
                .content()
                .await,
            vec![4, 42]
        );
        f.tool.mode.store(0, SeqCst);
        f.jobs
            .change(&f.user, queued.request.id, queued.attempt, Change::Retry)
            .await
            .unwrap();
        f.worker.step().await.unwrap();
        assert!(matches!(
            f.jobs.download(&f.user, JOB, FIRST).await,
            Err(Error::Missing)
        ));
        assert_eq!(
            f.jobs
                .download(&f.user, JOB, SECOND)
                .await
                .unwrap()
                .content()
                .await,
            vec![5, 42]
        );
        assert_eq!(
            f.jobs
                .download(&f.admin, JobId(id(12)), FIRST)
                .await
                .unwrap()
                .content()
                .await,
            vec![4, 42]
        );
        let list = f.jobs.for_file(&f.user, FILE).await.unwrap();
        assert_eq!(list[0].plates[0].state, State::Superseded);
        assert_eq!(list[1].phase(), Phase::Sliced);
        assert_eq!(f.db.plate_count().await, 3);
    }
}

#[tokio::test]
async fn retained_results_do_not_fill_waiting_slots_and_retry_cannot_exceed_the_queue() {
    let mut f = Fixture::new(false).await;
    let plates = [FIRST, SECOND, THIRD, PlateId(id(44))];
    for n in 10..19 {
        let request = Request {
            id: JobId(id(n)),
            ..request()
        };
        f.jobs
            .submit(&f.user, request, uploads(&plates))
            .await
            .unwrap();
        for _ in plates {
            assert!(f.worker.step().await.unwrap());
        }
    }
    let history = f.jobs.for_file(&f.user, FILE).await.unwrap();
    assert_eq!(history.len(), 9);
    assert_eq!(history[8].phase(), Phase::Sliced);
    let cancelled = f.submit(&[FIRST]).await;
    f.jobs
        .change(&f.user, JOB, cancelled.attempt, Change::Cancel)
        .await
        .unwrap();
    for n in 20..28 {
        let request = Request {
            id: JobId(id(n)),
            ..request()
        };
        f.jobs
            .submit(&f.user, request, uploads(&plates))
            .await
            .unwrap();
    }
    assert!(matches!(
        f.jobs
            .change(&f.user, JOB, cancelled.attempt, Change::Retry)
            .await,
        Err(Error::Busy)
    ));
}

#[tokio::test]
async fn refuse_hooks_unknown_settings_wrong_engines_and_excessive_overrides_before_enqueue() {
    let f = Fixture::new(false).await;
    for name in [
        "post_process",
        "machine_start_gcode",
        "afterLayerScript",
        " ",
    ] {
        let mut overrides = profiles();
        overrides.overrides.insert(name.into(), "bad".into());
        let attempt = Request {
            settings: Settings::PrusaSlicer(overrides),
            ..request()
        };
        assert!(matches!(
            f.jobs.availability(&f.user, &attempt).await,
            Err(Error::Invalid)
        ));
    }
    for settings in [Settings::OrcaSlicer(profiles()), layer(&"x".repeat(131072))] {
        let mut plates = uploads(&[FIRST]);
        plates[0].settings = Some(settings);
        assert!(matches!(
            f.jobs.submit(&f.user, request(), plates).await,
            Err(Error::Invalid)
        ));
    }
    let mut unsupported = profiles();
    unsupported
        .overrides
        .insert("unknown".into(), "0.15".into());
    let mut plates = uploads(&[FIRST]);
    plates[0].settings = Some(Settings::PrusaSlicer(unsupported));
    assert!(matches!(
        f.jobs.submit(&f.user, request(), plates).await,
        Err(Error::Unavailable(Unavailable::UnsupportedSettings))
    ));
    assert!(f.jobs.for_file(&f.user, FILE).await.unwrap().is_empty());
}
