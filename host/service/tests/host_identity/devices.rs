use prism3d_contracts::host::devices_v1::{Authority, DeviceError, DeviceHost};

use super::*;

#[tokio::test]
async fn guest_monitoring_holds_the_open_policy_and_never_authorizes_control() {
    let db = database().await;
    let identity = LocalIdentity::new(host(&db.pool).await);
    let guest = identity.verified_guest().await.unwrap().unwrap();
    let hold = |action| Authority::hold(&identity, &guest, action);
    assert_eq!(
        hold(Action::Administer).await.err(),
        Some(DeviceError::Forbidden)
    );
    assert_eq!(
        hold(Action::Submit).await.err(),
        Some(DeviceError::Forbidden)
    );

    let view = hold(Action::ViewWorkshop).await.unwrap();
    let change = require_sign_in(&db.pool, true);
    tokio::pin!(change);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut change)
            .await
            .is_err()
    );
    drop(view);
    change.await;
    assert_eq!(
        hold(Action::ViewWorkshop).await.err(),
        Some(DeviceError::Forbidden)
    );
}

#[tokio::test]
async fn device_authority_is_bound_to_one_audience_and_never_downgrades_a_session_to_guest() {
    let db = database().await;
    let pool = &db.pool;
    member(pool, &[PRINTER]).await;
    let host = host(pool).await;
    let identity = LocalIdentity::new(host.clone());
    let other = LocalIdentity::new(host);
    let headers = session_headers(Way::Passkey(PASSKEY), VERSION);
    let caller = verified_caller(&identity, &headers).await;
    let source = other.home_assistant_devices(Uuid::from_u128(42).into());
    assert_eq!(
        source.begin(&caller, Action::ViewWorkshop).await.err(),
        Some(DeviceError::Identity(IdentityError::NotAdmitted))
    );
    let view = || Authority::hold(&identity, &caller, Action::ViewWorkshop);
    drop(view().await.unwrap());
    fixture_query!(execute, pool, "delete from passkeys").unwrap();
    assert_eq!(view().await.err(), Some(DeviceError::Forbidden));
    close(pool).await;
    assert_eq!(view().await.err(), Some(DeviceError::Unavailable));
}
