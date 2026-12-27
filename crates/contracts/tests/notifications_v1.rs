use prism3d_contracts::host::notifications_v1::{Access, Caller, Error, Grant, VERSION, bind};

#[test]
fn registrations_bind_one_scope_to_one_release_instance() {
    assert_eq!(VERSION, 1);
    let (storage, access): (Grant, Access) = bind(Caller::Storage);
    let (foreign, _) = bind(Caller::Machines);
    let (restarted, _) = bind(Caller::Storage);
    assert_eq!(access.authorize(&storage), Ok(Caller::Storage));
    assert_eq!(access.authorize(&foreign), Err(Error::Forbidden));
    assert_eq!(access.authorize(&restarted), Err(Error::Forbidden));
}
