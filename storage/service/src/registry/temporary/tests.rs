use super::*;
use prism3d_contracts::storage::objects_v1::{WriteRequest, bind_owner};
use sha2::{Digest, Sha256};

struct Once(bool);
impl ByteStream for Once {
    fn read<'a>(&'a mut self, buffer: &'a mut [u8]) -> Operation<'a, usize> {
        Box::pin(async move {
            if self.0 {
                return Ok(0);
            }
            self.0 = true;
            buffer[0] = 19;
            Ok(1)
        })
    }
}

#[tokio::test]
async fn a_racing_library_reservation_resamples_before_consuming_either_stream() {
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let library = base.join("library");
    std::fs::create_dir(&library).unwrap();
    let registry = Arc::new(
        LocalRegistry::sqlite(
            sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap(),
            [("local".to_owned(), library)].into(),
        )
        .await
        .unwrap(),
    );
    let location = registry.register("local", "Library").await.unwrap().id;
    let (grant, access) = bind_owner(Uuid::new_v4().into());
    let objects = registry.objects(access);
    let directory = Directory::open(
        base.join("temporary"),
        RootMarkerId(Uuid::new_v4()),
        &registry.open(location).await.unwrap(),
        Mount::Fresh,
    )
    .unwrap();
    let files = LocalFiles {
        registry: registry.clone(),
        location,
        directory: Arc::new(directory),
        budget: 4096,
    };
    let content = Content {
        bytes: 1,
        sha256: Sha256::digest([19]).into(),
    };
    let reserve = async || {
        let write = WriteRequest {
            id: Uuid::new_v4().into(),
            location,
            content,
        };
        objects.reserve(&grant, write).await.unwrap();
    };
    for expected in [Some(content.sha256), None] {
        let ready = stage_after_one_race(&files, expected, &reserve).await;
        assert_eq!(ready.reference().content, content);
        drop(ready);
    }
    let mut untouched = Once(false);
    let error = files
        .stage_after_sample(1, None, &mut untouched, reserve)
        .await
        .err();
    assert_eq!(error, Some(StorageError::Conflict));
    assert!(!untouched.0);
    assert!(files.stage(1, None, &mut untouched).await.is_ok());
}

async fn stage_after_one_race(
    files: &LocalFiles,
    expected: Option<[u8; 32]>,
    reserve: impl AsyncFn(),
) -> Box<dyn Pending> {
    let mut calls = 0;
    let inject = async || {
        calls += 1;
        if calls == 1 {
            reserve().await;
        }
    };
    let ready = files
        .stage_after_sample(1, expected, &mut Once(false), inject)
        .await
        .unwrap();
    assert_eq!(calls, 2);
    ready
}
