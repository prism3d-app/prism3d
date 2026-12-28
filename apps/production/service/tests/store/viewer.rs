//! The submitter lookup can outlast the viewer's access.

use std::{
    pin::Pin,
    sync::{Arc, Mutex},
};

use prism3d_contracts::{
    host::{
        identity_v1::{
            Action, AdmissionTarget, Caller, CallerAudience, Identity, IdentityError, ProfileId,
            bind_caller_audience,
        },
        production_access_v1::{
            Operation, ProductionAccess, ProductionAccessGrant, ProductionSubmitters,
            RecordedSubmitter, SubmitterAssignment, SubmitterStatus, bind_production_access,
        },
    },
    machines::MachineId,
};
use production_service::{Queue, ReadError};
use uuid::Uuid;

type Decision = Result<ProfileId, IdentityError>;
type Answer<'a> = Pin<Box<dyn Future<Output = Decision> + Send + 'a>>;

struct Host {
    audience: CallerAudience,
    access: ProductionAccess,
    viewer: Mutex<Decision>,
    after_lookup: Decision,
}

impl Identity for Host {
    fn admit<'a>(&'a self, _: &'a Caller, _: AdmissionTarget) -> Answer<'a> {
        panic!("admission alone does not authorize queue reads")
    }

    fn authorize<'a>(&'a self, caller: &'a Caller, action: Action) -> Answer<'a> {
        Box::pin(async move {
            self.audience.evidence::<()>(caller)?;
            assert_eq!(action, Action::ViewProduction);
            *self.viewer.lock().unwrap()
        })
    }
}

impl ProductionSubmitters for Host {
    fn submitter_status<'a>(
        &'a self,
        grant: &'a ProductionAccessGrant,
        _: RecordedSubmitter,
    ) -> Operation<'a, SubmitterStatus> {
        Box::pin(async move {
            self.access.authorize(grant)?;
            *self.viewer.lock().unwrap() = self.after_lookup;
            Ok(SubmitterStatus::Current)
        })
    }

    fn capture_submitter<'a>(
        &'a self,
        _: &'a ProductionAccessGrant,
        _: &'a Caller,
    ) -> Operation<'a, RecordedSubmitter> {
        panic!("queue reads cannot submit work")
    }

    fn submitter_assignment<'a>(
        &'a self,
        _: &'a ProductionAccessGrant,
        _: RecordedSubmitter,
        _: MachineId,
    ) -> Operation<'a, SubmitterAssignment> {
        panic!("queue reads cannot assign printers")
    }
}

#[tokio::test]
async fn only_the_original_authorized_viewer_can_receive_the_queue_page() {
    let db = super::Database::fresh().await;
    let store = super::queued(&db).await;
    let profile = ProfileId::from(Uuid::new_v4());
    for after_lookup in [
        Err(IdentityError::NotAdmitted),
        Err(IdentityError::Unavailable),
        Ok(ProfileId::from(Uuid::new_v4())),
        Ok(profile),
    ] {
        let (issuer, audience) = bind_caller_audience();
        let (grant, access) = bind_production_access();
        let host = Arc::new(Host {
            audience,
            access,
            viewer: Mutex::new(Ok(profile)),
            after_lookup,
        });
        let queue = Queue::new(store.clone(), host.clone(), host, grant);
        let result = queue.list(&issuer.issue(()), 0).await;
        match after_lookup {
            Ok(id) if id == profile => assert_eq!(result.unwrap().len(), 2),
            Ok(_) => assert!(matches!(
                result,
                Err(ReadError::Viewer(IdentityError::NotAdmitted))
            )),
            Err(expected) => {
                assert!(matches!(result, Err(ReadError::Viewer(error)) if error == expected))
            }
        }
    }
}
