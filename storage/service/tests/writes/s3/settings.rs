use std::time::Duration;

use prism3d_storage::registry::settings::{Error, Update, apply, read};
use prism3d_storage::registry::{LocalRegistry, Locations};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};

use super::*;

const MARKER: &str = ".prism3d-storage-v1";

fn add(bucket: &BucketFixture, endpoint: &str) -> Update {
    Update::AddS3 {
        name: "Remote".into(),
        endpoint: Some(endpoint.into()),
        region: REGION.into(),
        bucket: bucket.name.clone(),
        access_key_id: bucket.server.access.clone(),
        secret_access_key: bucket.server.secret.clone(),
    }
}

fn session() -> (Host, Caller) {
    let (issuer, audience) = bind_caller_audience();
    let caller = issuer.issue(ProfileId::from(Uuid::new_v4()));
    (Host(audience), caller)
}

async fn marker(bucket: &BucketFixture) -> Vec<u8> {
    let response = bucket
        .control
        .get_object()
        .bucket(&bucket.name)
        .key(MARKER)
        .send()
        .await
        .unwrap();
    response.body.collect().await.unwrap().into_bytes().to_vec()
}

async fn catalog(locations: &Locations, host: &Host, caller: &Caller) -> Value {
    let report = read(locations, host, caller).await.unwrap();
    serde_json::to_value(report).unwrap()["locations"].take()
}

// Model losing Admin access during the remote operation, independently of
// how many authorization checks precede it.
struct UntilMarked<'a>(&'a Host, &'a BucketFixture);

impl Identity for UntilMarked<'_> {
    fn admit<'a>(
        &'a self,
        caller: &'a Caller,
        target: AdmissionTarget,
    ) -> std::pin::Pin<Box<dyn Future<Output = Result<Admission, IdentityError>> + Send + 'a>> {
        self.0.admit(caller, target)
    }

    fn authorize<'a>(
        &'a self,
        caller: &'a Caller,
        action: Action,
    ) -> std::pin::Pin<Box<dyn Future<Output = Result<Admission, IdentityError>> + Send + 'a>> {
        Box::pin(async move {
            let listing = self
                .1
                .control
                .list_objects_v2()
                .bucket(&self.1.name)
                .prefix(MARKER)
                .send()
                .await
                .unwrap();
            if !listing.contents().is_empty() {
                return Err(IdentityError::Forbidden);
            }
            self.0.authorize(caller, action).await
        })
    }
}

#[tokio::test]
async fn a_newly_authorized_add_can_finish_only_the_original_pending_enrollment() {
    on_both_engines(async |fixture| {
        let bucket = BucketFixture::fresh().await;
        let connect = async |key| {
            let registry = fixture
                .connect()
                .await
                .with_s3(bucket.deployment(key, &bucket.name));
            Arc::new(registry).locations()
        };
        let edit = || add(&bucket, &bucket.server.endpoint);
        let (host, caller) = session();
        let revoked = UntilMarked(&host, &bucket);
        let first = connect(DEPLOYMENT_KEY).await;
        assert_eq!(
            apply(&first, &revoked, &caller, edit()).await,
            Err(Error::Forbidden)
        );
        assert_eq!(catalog(&first, &host, &caller).await, json!([]));
        drop(first);

        // Even a successful retry must not PUT an already installed marker.
        bucket.deny_uploads(MARKER).await;
        let wrong_key = connect([99; 32]).await;
        assert_eq!(
            apply(&wrong_key, &host, &caller, edit()).await,
            Err(Error::Unavailable)
        );
        let other = BucketFixture::fresh().await;
        let remapped = fixture
            .connect()
            .await
            .with_s3(other.deployment(DEPLOYMENT_KEY, &other.name));
        assert_eq!(
            remapped
                .admin(&host)
                .enroll_bucket(&caller, DEPLOYMENT_SLOT, "Remote", other.credentials())
                .await,
            Err(AdminError::Conflict)
        );
        let resumed = connect(DEPLOYMENT_KEY).await;
        let admin = resumed.admin(&host);
        let expired =
            BucketCredentials::new(bucket.server.access.clone(), "expired".into()).unwrap();
        assert_eq!(
            admin
                .enroll_bucket(&caller, DEPLOYMENT_SLOT, "Remote", expired)
                .await,
            Err(StorageError::Unavailable.into())
        );
        assert_eq!(
            admin
                .enroll_bucket(&caller, DEPLOYMENT_SLOT, "Other", bucket.credentials())
                .await,
            Err(AdminError::Conflict)
        );
        assert_eq!(
            apply(&resumed, &revoked, &caller, edit()).await,
            Err(Error::Forbidden)
        );
        bucket.custody.0.store(true, Ordering::Release);
        assert_eq!(
            apply(&resumed, &host, &caller, edit()).await,
            Err(Error::Unavailable)
        );
        bucket.custody.0.store(false, Ordering::Release);
        assert_eq!(catalog(&resumed, &host, &caller).await, json!([]));
        apply(&resumed, &host, &caller, edit()).await.unwrap();
        let saved = catalog(&resumed, &host, &caller).await;
        assert_eq!(saved[0]["health"], "available");
        assert_eq!(saved[0]["name"], "Remote");
        assert_eq!(
            apply(&resumed, &host, &caller, edit()).await,
            Err(Error::Conflict)
        );
        assert_eq!(catalog(&resumed, &host, &caller).await, saved);
    })
    .await;
}

#[tokio::test]
async fn retries_refuse_extra_objects_and_a_foreign_marker_without_replacing_it() {
    on_both_engines(async |fixture| {
        let bucket = BucketFixture::fresh().await;
        let registry = fixture
            .connect()
            .await
            .with_s3(bucket.deployment(DEPLOYMENT_KEY, &bucket.name));
        let locations = Arc::new(registry).locations();
        let (host, caller) = session();
        let edit = || add(&bucket, &bucket.server.endpoint);
        let revoked = UntilMarked(&host, &bucket);
        assert_eq!(
            apply(&locations, &revoked, &caller, edit()).await,
            Err(Error::Forbidden)
        );
        bucket.mutate("unrelated", b"preserve").await;
        assert_eq!(
            apply(&locations, &host, &caller, edit()).await,
            Err(Error::Conflict)
        );
        bucket
            .control
            .delete_object()
            .bucket(&bucket.name)
            .key("unrelated")
            .send()
            .await
            .unwrap();

        let foreign = b"01234567-89ab-cdef-0123-456789abcdef";
        bucket.mutate(MARKER, foreign).await;
        assert_eq!(
            apply(&locations, &host, &caller, edit()).await,
            Err(Error::Unavailable)
        );
        assert_eq!(marker(&bucket).await, foreign);
        assert_eq!(catalog(&locations, &host, &caller).await, json!([]));
    })
    .await;
}

async fn gated(bucket: &BucketFixture) -> (TcpListener, String, S3Deployment) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let protected = ProtectedBucket::new(
        &endpoint,
        REGION,
        &bucket.name,
        TEST_BUDGET,
        bucket.custody.clone(),
        S3Transport::TrustedPrivateHttp,
    )
    .unwrap();
    let deployment =
        S3Deployment::new(DEPLOYMENT_KEY, [(DEPLOYMENT_SLOT.into(), protected)].into());
    (listener, endpoint, deployment)
}

async fn stall_list(
    listener: &TcpListener,
    request: impl Future<Output = Result<(), Error>>,
) -> TcpStream {
    tokio::select! {
        result = request => panic!("expected a pending list, got {result:?}"),
        connection = listener.accept() => connection.unwrap().0,
    }
}

async fn relay(bucket: &BucketFixture, listener: &TcpListener, mut client: TcpStream) {
    let upstream = bucket.server.endpoint.strip_prefix("http://").unwrap();
    loop {
        let mut server = TcpStream::connect(upstream).await.unwrap();
        tokio::io::copy_bidirectional(&mut client, &mut server)
            .await
            .unwrap();
        client = listener.accept().await.unwrap().0;
    }
}

#[tokio::test]
async fn a_late_pre_put_refusal_cannot_delete_another_attempts_pending_marker() {
    on_both_engines(async |fixture| {
        let bucket = BucketFixture::fresh().await;
        let (listener, endpoint, deployment) = gated(&bucket).await;
        let locations = Arc::new(fixture.connect().await.with_s3(deployment)).locations();
        let (host, caller) = session();
        let save = || apply(&locations, &host, &caller, add(&bucket, &endpoint));

        let first = save();
        tokio::pin!(first);
        let stalled = stall_list(&listener, &mut first).await;
        let retry = save();
        tokio::pin!(retry);
        let active = stall_list(&listener, &mut retry).await;
        // Fail the first LIST after the retry has taken the claim, but before
        // its PUT. The second request must still be able to confirm that row.
        drop(stalled);
        assert_eq!(first.await, Err(Error::Conflict));
        tokio::select! {
            () = relay(&bucket, &listener, active) => unreachable!(),
            result = retry => result.unwrap(),
        }
        assert_eq!(locations.enrolled().await.unwrap()[0].name, "Remote");
    })
    .await;
}

#[tokio::test]
async fn a_timed_out_list_can_resume_the_same_claim_through_settings() {
    let bucket = BucketFixture::fresh().await;
    let (listener, endpoint, deployment) = gated(&bucket).await;
    let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
    let registry = LocalRegistry::sqlite(pool.clone(), Default::default())
        .await
        .unwrap();
    let registry = Arc::new(registry.with_s3(deployment));
    let locations = registry.locations();
    let (host, caller) = session();
    // Stall the first connection after the durable claim, before any PUT.
    let mut original = add(&bucket, &endpoint);
    if let Update::AddS3 {
        secret_access_key, ..
    } = &mut original
    {
        *secret_access_key = "expired".into();
    }
    let first = apply(&locations, &host, &caller, original);
    tokio::pin!(first);
    let stalled = stall_list(&listener, &mut first).await;
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(9)).await;
    assert_eq!(first.await, Err(Error::Unavailable));
    tokio::time::resume();
    drop(stalled);
    let (id, expected): (Uuid, Uuid) =
        sqlx::query_as("select id, marker from storage_locations where not bucket_ready")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(catalog(&locations, &host, &caller).await, json!([]));
    // A pending claim is not a destination, even for a caller that knows its ID.
    let warnings = registry.warning_source();
    assert!(warnings.destinations().await.unwrap().is_empty());
    assert_eq!(
        warnings.sample(id.into()).await,
        Err(StorageError::Conflict)
    );

    // Restore the same endpoint, without changing the deployment fingerprint.
    let forward = async {
        let (client, _) = listener.accept().await.unwrap();
        relay(&bucket, &listener, client).await;
    };
    let resume = async {
        // Losing authorization on a retry must still prevent publication.
        let revoked = UntilMarked(&host, &bucket);
        assert_eq!(
            apply(&locations, &revoked, &caller, add(&bucket, &endpoint)).await,
            Err(Error::Forbidden)
        );
        assert_eq!(catalog(&locations, &host, &caller).await, json!([]));
        apply(&locations, &host, &caller, add(&bucket, &endpoint))
            .await
            .unwrap();
        let saved = catalog(&locations, &host, &caller).await;
        assert_eq!(saved[0]["id"], json!(id));
        assert_eq!(saved[0]["health"], "available");
    };
    tokio::select! {
        () = forward => unreachable!(),
        () = resume => (),
    }
    assert_eq!(marker(&bucket).await, expected.to_string().as_bytes());
    assert_eq!(warnings.destinations().await.unwrap(), [id.into()]);
}

#[tokio::test]
async fn bucket_admin_requires_an_approved_slot_and_retains_the_verified_pair_on_failure() {
    on_both_engines(async |fixture| {
        let bucket = BucketFixture::fresh().await;
        let registry = fixture.connect().await.with_s3(bucket.deployment(DEPLOYMENT_KEY, &bucket.name));
        let locations = Arc::new(registry).locations();
        let (issuer, audience) = bind_caller_audience();
        let caller = issuer.issue(ProfileId::from(Uuid::new_v4()));
        let host = Host(audience);
        let save = async |edit: Value| {
            apply(&locations, &host, &caller, serde_json::from_value(edit).unwrap()).await
        };
        let overview = async || {
            let report = read(&locations, &host, &caller).await.unwrap();
            let public = serde_json::to_value(report).unwrap();
            let serialized = public.to_string();
            assert!(!serialized.contains(&bucket.server.secret));
            assert!(!serialized.contains(&bucket.server.access));
            assert!(!serialized.contains(&bucket.server.endpoint));
            assert!(!serialized.contains(&bucket.name));
            public
        };
        let mut edit = json!({
            "action":"add_s3","name":"Remote","endpoint":bucket.server.endpoint,"bucket":"unknown",
            "region":REGION,"access_key_id":bucket.server.access,"secret_access_key":bucket.server.secret
        });
        assert_eq!(save(edit.clone()).await, Err(Error::Conflict));
        edit["bucket"] = json!(bucket.name);
        save(edit).await.unwrap();
        let saved = overview().await;
        assert_eq!(saved["can_add_s3"], true);
        let location = &saved["locations"][0];
        assert_eq!(location["health"], "available");
        assert_eq!(location["kind"], "s3");
        assert_eq!(location["capacity"]["free_bytes"], Value::Null);
        assert_eq!(location["capacity"]["deployment_limit_bytes"], "8192");
        let mut rotation = json!({
            "action":"rotate","id":location["id"],"revision":location["revision"],
            "access_key_id":bucket.server.access,"secret_access_key":"not-the-saved-key"
        });
        assert_eq!(save(rotation.clone()).await, Err(Error::Unavailable));
        assert_eq!(overview().await, saved);
        rotation["secret_access_key"] = json!(bucket.server.secret);
        save(rotation).await.unwrap();
        assert_ne!(overview().await["locations"][0]["revision"], location["revision"]);
        bucket.custody.0.store(true, Ordering::Release);
        let uncertain = overview().await;
        assert_eq!(uncertain["locations"][0]["health"], "unknown");
        assert_eq!(uncertain["locations"][0]["capacity"], Value::Null);
    }).await;
}
