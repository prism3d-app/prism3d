use super::*;
use std::path::PathBuf;

fn temporary_files(db: &Db) -> Vec<PathBuf> {
    std::fs::read_dir(db.root().join("temporary"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.file_name().unwrap() != ".prism3d-storage")
        .collect()
}

// Generate the fixture on demand; the test adapter echoes each read before
// appending its own suffix, without collecting a complete file on either side.
struct Repeating(usize);

impl ByteStream for Repeating {
    fn read<'a>(&'a mut self, buffer: &'a mut [u8]) -> objects_v1::Operation<'a, usize> {
        Box::pin(async move {
            assert!(buffer.len() <= 64 * 1024);
            let n = self.0.min(buffer.len());
            buffer[..n].fill(67);
            self.0 -= n;
            Ok(n)
        })
    }
}

#[tokio::test]
async fn a_large_plate_and_its_output_stream_through_verified_local_files() {
    for pg in [false, true] {
        let mut f = Fixture::new(pg).await;
        let mut data = uploads(&[FIRST]);
        let mut digest = Sha256::new();
        for _ in 0..1024 {
            digest.update([67_u8; 4096]);
        }
        data[0].input_bytes = 4 * 1024 * 1024;
        data[0].checksum = Checksum(digest.clone().finalize().into());
        data[0].stream = Box::new(Repeating(4 * 1024 * 1024));
        f.jobs.submit(&f.user, request(), data).await.unwrap();
        f.worker.step().await.unwrap();
        let output = f.jobs.download(&f.user, JOB, FIRST).await.unwrap();
        digest.update([42]);
        let expected = Checksum(digest.finalize().into());
        assert_eq!(output.checksum, expected);
        assert_eq!(output.size, 4 * 1024 * 1024 + 1);
        assert_eq!(stream_digest(output).await, expected);
        assert_eq!(temporary_files(&f.db).len(), 2);
    }
}

async fn stream_digest(mut output: Download) -> Checksum {
    let mut read = Sha256::new();
    let mut chunk = [0; 8192];
    loop {
        let n = output.stream.read(&mut chunk).await.unwrap();
        if n == 0 {
            break;
        }
        read.update(&chunk[..n]);
    }
    Checksum(read.finalize().into())
}

#[tokio::test]
async fn a_bad_second_plate_never_leaves_a_first_plate_or_a_job() {
    let mut f = Fixture::new(false).await;
    for bytes in [vec![], vec![5, 6], vec![6]] {
        let mut plates = uploads(&[FIRST, SECOND]);
        plates[1].stream = Box::new(SourceBytes(std::io::Cursor::new(bytes)));
        assert!(matches!(
            f.jobs.submit(&f.user, request(), plates).await,
            Err(Error::Invalid)
        ));
        assert!(temporary_files(&f.db).is_empty());
        assert_eq!(f.db.plate_count().await, 0);
        assert!(!f.worker.step().await.unwrap());
    }
}

struct Stalled(Arc<Notify>);
impl ByteStream for Stalled {
    fn read<'a>(&'a mut self, _: &'a mut [u8]) -> objects_v1::Operation<'a, usize> {
        Box::pin(async move {
            self.0.notify_one();
            std::future::pending().await
        })
    }
}

#[tokio::test]
async fn abandoning_a_stalled_upload_returns_the_bytes_and_the_upload_slot() {
    let f = Fixture::new(false).await;
    let ready = Arc::new(Notify::new());
    let mut data = uploads(&[FIRST]);
    data[0].stream = Box::new(Stalled(ready.clone()));
    let mut pending = Box::pin(f.jobs.submit(&f.user, request(), data));
    tokio::select! {
        _=&mut pending=>panic!("stalled input finished"),
        ()=ready.notified()=>{},
        ()=tokio::time::sleep(RENDEZVOUS)=>panic!("upload never reached the stalled reader"),
    }
    assert_eq!(temporary_files(&f.db).len(), 1);
    assert!(matches!(
        f.jobs.submit(&f.user, request(), uploads(&[FIRST])).await,
        Err(Error::Busy)
    ));
    drop(pending);
    assert!(temporary_files(&f.db).is_empty());
    assert_eq!(f.submit(&[FIRST]).await.phase(), Phase::Waiting);
}

#[tokio::test]
async fn expiry_defers_physical_deletion_until_the_open_download_finishes() {
    for pg in [false, true] {
        let mut f = Fixture::new(pg).await;
        f.submit(&[FIRST]).await;
        f.worker.step().await.unwrap();
        let result = f.jobs.download(&f.user, JOB, FIRST).await.unwrap();
        let path = result.stream.path().to_owned();
        assert_eq!(temporary_files(&f.db).len(), 2);
        f.host.clock.store(86500, SeqCst);
        assert!(!f.worker.step().await.unwrap());
        assert_eq!(temporary_files(&f.db), [path]);
        assert!(matches!(
            f.jobs.download(&f.user, JOB, FIRST).await,
            Err(Error::Missing)
        ));
        assert_eq!(result.content().await, [4, 42]);
        assert!(!f.worker.step().await.unwrap());
        assert!(temporary_files(&f.db).is_empty());
    }
}

#[tokio::test]
async fn while_a_plate_is_running_even_a_later_expiry_sweep_keeps_its_input() {
    let mut f = Fixture::new(false).await;
    f.submit(&[FIRST]).await;
    f.tool.mode.store(1, SeqCst);
    let input = temporary_files(&f.db).remove(0);
    let sweep = async {
        f.tool.started.notified().await;
        f.host.clock.store(200_000, SeqCst);
        let next = Request {
            id: JobId(id(57)),
            ..request()
        };
        f.jobs
            .submit(&f.user, next, uploads(&[SECOND]))
            .await
            .unwrap();
        assert_eq!(tokio::fs::read(&input).await.unwrap(), [4]);
        f.tool.release.notify_one();
    };
    let (worked, ()) = together(f.worker.step(), sweep).await;
    assert!(worked.unwrap());
    assert_eq!(
        f.jobs
            .download(&f.user, JOB, FIRST)
            .await
            .unwrap()
            .content()
            .await,
        [4, 42]
    );
}

#[tokio::test]
async fn a_missing_input_or_output_only_retires_the_plate_that_needs_it() {
    for pg in [false, true] {
        for restart in [false, true] {
            recover_partial_loss(pg, restart).await;
        }
    }
}

async fn recover_partial_loss(pg: bool, restart: bool) {
    let mut f = Fixture::new(pg).await;
    let fourth = PlateId(id(27));
    let job = f.submit(&[FIRST, SECOND, THIRD, fourth]).await;
    for _ in 0..3 {
        assert!(f.worker.step().await.unwrap());
    }
    let next = Request {
        id: JobId(id(45)),
        source: Source::Device(DraftId(id(99))),
        ..request()
    };
    f.jobs
        .submit(&f.user, next.clone(), uploads(&[PlateId(id(39))]))
        .await
        .unwrap();
    lose_selected_files(&f.db).await;
    if restart {
        drop(f.worker);
        drop(f.jobs);
        (f.jobs, f.worker) = f.db.open(f.host.clone(), engines(&f.tool)).await;
        // During the repair pass even the orphaned second input survives.
        assert_eq!(temporary_files(&f.db).len(), 3);
    }
    verify_survivors(f, job, next.id).await;
}

async fn lose_selected_files(db: &Db) {
    for file in temporary_files(db) {
        let bytes = tokio::fs::read(&file).await.unwrap();
        // Only input, only output, both, and the sole input of waiting work.
        if matches!(bytes.as_slice(), [4] | [5, 42] | [6] | [6, 42] | [27]) {
            tokio::fs::remove_file(file).await.unwrap();
        }
    }
}

async fn verify_survivors(mut f: Fixture, job: Job, next: JobId) {
    assert!(f.worker.step().await.unwrap());
    assert!(!f.worker.step().await.unwrap());
    assert_eq!(
        f.jobs
            .download(&f.user, JOB, FIRST)
            .await
            .unwrap()
            .content()
            .await,
        [4, 42]
    );
    assert_eq!(
        f.jobs
            .download(&f.user, next, PlateId(id(39)))
            .await
            .unwrap()
            .content()
            .await,
        [39, 42]
    );
    let repaired = f.job().await;
    assert!(
        repaired.plates[1..]
            .iter()
            .all(|p| p.state == State::SliceAgain)
    );
    assert!(matches!(
        f.jobs
            .change(&f.user, JOB, job.attempt, Change::Retry)
            .await,
        Err(Error::Conflict)
    ));
    assert_eq!(temporary_files(&f.db).len(), 3);
    verify_reopen(f, repaired).await;
}

async fn verify_reopen(f: Fixture, repaired: Job) {
    drop(f.worker);
    drop(f.jobs);
    let (jobs, mut worker) = f.db.open(f.host, engines(&f.tool)).await;
    assert!(!worker.step().await.unwrap());
    assert_eq!(status(&jobs, &f.user).await, repaired);
}

#[tokio::test]
async fn an_input_lock_is_retryable_and_a_vanished_download_is_missing() {
    let mut f = Fixture::new(false).await;
    let job = f.submit(&[FIRST]).await;
    let path = temporary_files(&f.db).remove(0);
    let lock = std::fs::File::open(&path).unwrap();
    lock.try_lock().unwrap();
    f.worker.step().await.unwrap();
    assert_eq!(
        f.job().await.plates[0].state,
        State::Failed(Failure::Stopped)
    );
    drop(lock);
    f.jobs
        .change(&f.user, JOB, job.attempt, Change::Retry)
        .await
        .unwrap();
    f.worker.step().await.unwrap();
    let result = f.jobs.download(&f.user, JOB, FIRST).await.unwrap();
    let output = result.stream.path().to_owned();
    drop(result);
    tokio::fs::remove_file(output).await.unwrap();
    assert!(matches!(
        f.jobs.download(&f.user, JOB, FIRST).await,
        Err(Error::Missing)
    ));
}

#[tokio::test]
async fn a_restore_without_temporary_files_requires_a_new_slice_on_both_stores() {
    for pg in [false, true] {
        let mut f = Fixture::new(pg).await;
        let job = f.submit(&[FIRST, SECOND]).await;
        f.worker.step().await.unwrap();
        drop(f.jobs);
        drop(f.worker);
        let root = f.db.root();
        tokio::fs::rename(root.join("temporary"), root.join("not-restored"))
            .await
            .unwrap();
        let restored = f.db.temporary().await;
        if pg {
            tokio::fs::remove_dir(root.join("temporary")).await.unwrap();
        }
        let (jobs, mut worker) =
            f.db.reopen(f.host, engines(&f.tool), restored)
                .await
                .unwrap();
        assert!(!worker.step().await.unwrap());
        assert!(
            status(&jobs, &f.user)
                .await
                .plates
                .iter()
                .all(|plate| plate.state == State::SliceAgain)
        );
        assert!(matches!(
            jobs.change(&f.user, JOB, job.attempt, Change::Retry).await,
            Err(Error::Conflict)
        ));
        assert!(matches!(
            jobs.download(&f.user, JOB, FIRST).await,
            Err(Error::Missing)
        ));
        assert!(temporary_files(&f.db).is_empty());
        let next = Request {
            id: JobId(id(9)),
            ..request()
        };
        jobs.submit(&f.user, next, uploads(&[FIRST])).await.unwrap();
        assert!(worker.step().await.unwrap());
        assert_eq!(
            jobs.download(&f.user, JobId(id(9)), FIRST)
                .await
                .unwrap()
                .content()
                .await,
            [4, 42]
        );
    }
}

#[tokio::test]
async fn bad_history_or_a_wrong_marker_never_authorizes_cleanup() {
    for corrupt_history in [false, true] {
        let f = Fixture::new(true).await;
        f.submit(&[FIRST]).await;
        drop(f.jobs);
        drop(f.worker);
        let orphan =
            f.db.root()
                .join("temporary")
                .join(format!(".temporary-{}", Uuid::new_v4()));
        tokio::fs::write(&orphan, b"pending").await.unwrap();
        let Db::Postgres(pg, _) = &f.db else {
            unreachable!()
        };
        if corrupt_history {
            sqlx::query("DELETE FROM slice_plates")
                .execute(&pg.pool)
                .await
                .unwrap();
        } else {
            tokio::fs::write(
                f.db.root().join("temporary/.prism3d-storage"),
                id(909).to_string(),
            )
            .await
            .unwrap();
        }
        let error =
            f.db.reopen(f.host, engines(&f.tool), f.db.temporary().await)
                .await;
        assert!(matches!(error, Err(StartError::Temporary)));
        assert_eq!(tokio::fs::read(&orphan).await.unwrap(), b"pending");
        assert_eq!(temporary_files(&f.db).len(), 2);
    }
}

#[tokio::test]
async fn oversized_output_is_rejected_before_creating_a_candidate() {
    let mut f = Fixture::new(false).await;
    f.submit(&[FIRST]).await;
    f.tool.mode.store(9, SeqCst);
    f.worker.step().await.unwrap();
    assert_eq!(f.job().await.plates[0].state, State::Failed(Failure::Limit));
    assert_eq!(temporary_files(&f.db).len(), 1);
}

#[tokio::test]
async fn a_full_area_is_a_space_failure_not_an_incomplete_slice() {
    let f = Fixture::new(false).await;
    drop(f.worker);
    drop(f.jobs);
    let (jobs, mut worker) =
        f.db.reopen(f.host, engines(&f.tool), f.db.bounded(4096).await)
            .await
            .unwrap();
    jobs.submit(&f.user, request(), uploads(&[FIRST]))
        .await
        .unwrap();
    worker.step().await.unwrap();
    assert_eq!(
        status(&jobs, &f.user).await.plates[0].state,
        State::Failed(Failure::DiskFull)
    );
    let next = Request {
        id: JobId(id(77)),
        ..request()
    };
    assert!(matches!(
        jobs.submit(&f.user, next, uploads(&[SECOND])).await,
        Err(Error::Space)
    ));
    assert_eq!(temporary_files(&f.db).len(), 1);
}
