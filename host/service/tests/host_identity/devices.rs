use prism3d_contracts::host::devices_v1::{Authority, DeviceError, DeviceHost};

use super::*;

#[tokio::test]
async fn monitoring_with_no_printer_scope_holds_the_grant_but_never_authorizes_control() {
    let db = database().await;
    user(&db.pool, &[]).await;
    let identity = LocalIdentity::new(host(&db.pool).await);
    let headers = session_headers(&db.pool, Way::Passkey(PASSKEY), VERSION).await;
    let caller = verified_caller(&identity, &headers).await;
    let hold = |action| Authority::hold(&identity, &caller, action);
    assert_eq!(
        hold(Action::Administer).await.err(),
        Some(DeviceError::Forbidden)
    );
    assert_eq!(
        hold(Action::Submit).await.err(),
        Some(DeviceError::Forbidden)
    );

    let view = hold(Action::ViewWorkshop).await.unwrap();
    let change = suspend(&db.pool);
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
async fn device_authority_requires_the_original_audience_and_current_credential() {
    let db = database().await;
    let pool = &db.pool;
    user(pool, &[PRINTER]).await;
    let host = host(pool).await;
    let identity = LocalIdentity::new(host.clone());
    let other = LocalIdentity::new(host);
    let headers = session_headers(pool, Way::Passkey(PASSKEY), VERSION).await;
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
