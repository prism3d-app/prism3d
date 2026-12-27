use std::{future::Future, pin::Pin, sync::Arc};

use prism3d_contracts::host::identity_v1::{
    Action, Admission, AdmissionTarget, Caller, CallerAudience, Identity, IdentityError,
    bind_caller_audience,
};
use prism3d_observations::{Observations, capture::Recorder};
use uuid::Uuid;

pub(super) struct Host(pub(super) CallerAudience);

type Decision<'a> = Pin<Box<dyn Future<Output = Result<Admission, IdentityError>> + Send + 'a>>;

impl Identity for Host {
    fn admit<'a>(&'a self, _: &'a Caller, _: AdmissionTarget) -> Decision<'a> {
        Box::pin(async { Ok(Admission::Guest) })
    }

    fn authorize<'a>(&'a self, caller: &'a Caller, action: Action) -> Decision<'a> {
        Box::pin(async move {
            let decision = *self.0.evidence::<Result<(), IdentityError>>(caller)?;
            decision?;
            if action != Action::Administer {
                return Err(IdentityError::Forbidden);
            }
            Ok(Admission::Profile(Uuid::from_u128(7).into()))
        })
    }
}

pub(super) async fn recorder(owner: &Observations) -> (Recorder, Caller) {
    let (issuer, audience) = bind_caller_audience();
    (
        owner
            .recorder(Arc::new(Host(audience)), 2.try_into().unwrap())
            .await
            .unwrap(),
        issuer.issue(Ok::<(), IdentityError>(())),
    )
}
