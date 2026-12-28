use super::revisions::{Library, upload, uuid};
use super::*;
use project_service::accounting::{Blocker, Error, Preview, Removal, preview};
use project_service::retention::{Change, Reference, Target};

pub(super) fn impact(result: Preview) -> (u64, u64) {
    let Preview::Impact {
        still_referenced,
        last_reference,
    } = result
    else {
        panic!("unexpectedly blocked: {result:?}");
    };
    (still_referenced.payload_bytes, last_reference.payload_bytes)
}

pub(super) fn blocked(result: Preview, reasons: &[Blocker]) {
    let Preview::Blocked(actual) = result else {
        panic!("expected blockers: {reasons:?}");
    };
    assert_eq!(actual, reasons.iter().copied().collect());
}

async fn save(case: &Library, bytes: &[u8], parent: Option<Uuid>) -> Uuid {
    let form = upload(Uuid::new_v4(), "part.step", bytes, parent);
    uuid(&case.save(form, 201).await["revision_id"])
}

#[tokio::test]
async fn branch_keeps_the_fork_and_sibling_but_drops_a_repeated_payload_only_once() {
    let storage = Rustfs::start().await;
    let case = Library::start(&storage).await;
    let root = save(&case, b"original", None).await;
    let fork = save(&case, b"fork", Some(root)).await;
    let left = save(&case, b"left", Some(fork)).await;
    let right = save(&case, b"shared", Some(fork)).await;
    let middle = save(&case, b"shared", Some(left)).await;
    let tip = save(&case, b"left", Some(middle)).await;
    let branch = |tip| Removal::Branch {
        project: case.id,
        tip,
    };
    let inspect = |tip| preview(case.api.pool(), case.writer, branch(tip));
    let before = case.files(case.writer).await;
    assert_eq!(impact(inspect(tip).await.unwrap()), (6, 4));
    assert_eq!(impact(inspect(right).await.unwrap()), (6, 0));
    assert!(matches!(inspect(middle).await, Err(Error::NotFound)));
    assert!(matches!(inspect(fork).await, Err(Error::NotFound)));
    assert!(matches!(
        inspect(uuid(&case.imported["revision_id"])).await,
        Err(Error::NotFound)
    ));
    let peer = Uuid::new_v4();
    assert_eq!(
        impact(preview(case.api.pool(), peer, branch(tip)).await.unwrap()),
        (6, 4)
    );
    assert!(matches!(
        inspect(Uuid::new_v4()).await,
        Err(Error::NotFound)
    ));
    assert_eq!(case.files(case.writer).await, before);
}

#[tokio::test]
async fn whole_project_removal_is_blocked_even_for_the_importing_profile() {
    let storage = Rustfs::start().await;
    let case = Library::start(&storage).await;
    for profile in [case.writer, Uuid::new_v4()] {
        blocked(
            preview(case.api.pool(), profile, Removal::Project(case.id))
                .await
                .unwrap(),
            &[Blocker::SharedProject],
        );
    }
    assert!(matches!(
        preview(
            case.api.pool(),
            case.writer,
            Removal::Project(Uuid::new_v4())
        )
        .await,
        Err(Error::NotFound)
    ));
}

#[tokio::test]
async fn package_parts_stay_referenced_when_only_the_exact_zip_loses_its_last_reference() {
    let storage = Rustfs::start().await;
    let case = Library::start(&storage).await;
    let original = fixture();
    let mut zip = ZipWriter::new_append(Cursor::new(original.clone())).unwrap();
    zip.set_comment("only the container changed").unwrap();
    let edited = zip.finish().unwrap().into_inner();
    let root = uuid(&case.imported["revision_id"]);
    let receipt = case
        .save(upload(Uuid::new_v4(), FILE_NAME, &edited, Some(root)), 201)
        .await;
    let target = Removal::Branch {
        project: case.id,
        tip: uuid(&receipt["revision_id"]),
    };
    let result = preview(case.api.pool(), case.writer, target).await.unwrap();
    let Preview::Impact {
        still_referenced,
        last_reference,
    } = result
    else {
        panic!("unexpectedly blocked: {result:?}");
    };
    assert_eq!(still_referenced.blob_count, 4);
    assert_eq!(last_reference.blob_count, 1);
    assert_eq!(last_reference.payload_bytes, edited.len() as u64);
    originals::assert_bytes(&case.api, case.writer, &case.imported, &original).await;
}

#[tokio::test]
async fn a_branch_is_blocked_by_protection_anywhere_in_its_tail_not_on_the_trunk() {
    let storage = Rustfs::start().await;
    let case = Library::start(&storage).await;
    let root = save(&case, b"base", None).await;
    let child = save(&case, b"part", Some(root)).await;
    let tip = save(&case, b"update", Some(child)).await;
    let target = Removal::Branch {
        project: case.id,
        tip,
    };
    let inspect = || preview(case.api.pool(), case.writer, target);
    case.put(
        &format!("revisions/{root}/pin"),
        json!({"pinned":true}),
        200,
    )
    .await;
    assert_eq!(impact(inspect().await.unwrap()), (0, 10));
    case.put(
        &format!("revisions/{child}/pin"),
        json!({"pinned":true}),
        200,
    )
    .await;
    blocked(inspect().await.unwrap(), &[Blocker::Pinned]);
    let output = upload(Uuid::new_v4(), "derived.stl", b"mesh", None);
    let inputs = json!({"revision_ids":[child]}).to_string();
    case.save(output.text("derivation", inputs), 201).await;
    snapshot_export::snapshot(&case.api, case.id, case.writer).await;
    blocked(
        inspect().await.unwrap(),
        &[Blocker::Pinned, Blocker::Dependency, Blocker::Snapshot],
    );
    blocked(
        preview(case.api.pool(), case.writer, Removal::Project(case.id))
            .await
            .unwrap(),
        &[Blocker::SharedProject, Blocker::Pinned, Blocker::Snapshot],
    );
}

#[tokio::test]
async fn production_and_late_history_protect_the_whole_selection() {
    let storage = Rustfs::start().await;
    let case = Library::start(&storage).await;
    let pool = case.api.pool();
    let root = save(&case, b"base", None).await;
    let tip = save(&case, b"part", Some(root)).await;
    let target = Removal::Branch {
        project: case.id,
        tip,
    };
    let inspect = || preview(pool, case.writer, target);
    let hold = Reference {
        id: Uuid::new_v4(),
        profile: case.writer,
        target: Target::Revision {
            project: case.id,
            revision: tip,
        },
    };
    hold.acquire(pool).await.unwrap();
    blocked(inspect().await.unwrap(), &[Blocker::Production]);
    for change in [Change::Start, Change::Uncertain] {
        hold.apply(pool, change).await.unwrap();
        blocked(inspect().await.unwrap(), &[Blocker::Production]);
    }
    hold.apply(pool, Change::Reconciled).await.unwrap();
    assert_eq!(impact(inspect().await.unwrap()), (0, 4));
    hold.apply(pool, Change::PrintRecorded).await.unwrap();
    blocked(inspect().await.unwrap(), &[Blocker::RecordedPrint]);
    blocked(
        preview(pool, case.writer, Removal::Project(case.id))
            .await
            .unwrap(),
        &[Blocker::SharedProject, Blocker::RecordedPrint],
    );
}

#[tokio::test]
async fn branch_removal_impact_tracks_current_locations_and_preserves_downloads() {
    let storage = Rustfs::start().await;
    let case = moves::LibraryMove::start(&storage, &storage.server.endpoint).await;
    let project = project_id(&case.project);
    let pool = case.api.pool();
    let root = response_json(case.save_step(Uuid::new_v4(), None, b"base").await, 201).await;
    let tip = response_json(
        case.save_step(Uuid::new_v4(), Some(&root), b"shared").await,
        201,
    )
    .await;
    let target = Removal::Branch {
        project,
        tip: uuid(&tip["revision_id"]),
    };
    let inspect = || preview(pool, case.writer, target);

    let peer = Uuid::new_v4();
    let form = form(Uuid::new_v4(), "Other project", SOURCE, fixture());
    let other = response_json(case.api.import(peer, form).await, 201).await;
    let response = case
        .api
        .project_request(reqwest::Method::POST, project_id(&other), "files")
        .header("X-Prism3D-Profile", peer.to_string())
        .header("X-Prism3D-Role", "user")
        .header("X-Prism3D-Upload", "1")
        .multipart(upload(Uuid::new_v4(), "copy.step", b"shared", None))
        .send()
        .await
        .unwrap();
    response_json(response, 201).await;
    assert_eq!(impact(inspect().await.unwrap()), (6, 0));

    case.move_to(case.writer, &case.project, &case.archive, 200)
        .await;
    assert_eq!(impact(inspect().await.unwrap()), (0, 6));
    originals::assert_bytes(&case.api, case.writer, &case.project, &fixture()).await;
    owner_sql!(
        pool,
        sqlx::query("update project_file_revisions set manifest_sha256=$2 where id=$1")
            .bind(uuid(&case.project["revision_id"]))
            .bind(&[0u8; 32][..]),
        execute
    )
    .unwrap();
    assert!(matches!(inspect().await, Err(Error::Invalid)));
}
