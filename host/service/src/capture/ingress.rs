//! One audience for the lifetime of the recorder, not one per request.

use std::{future::Future, pin::Pin, sync::Arc};

use axum::http::StatusCode;
use prism3d_contracts::host::identity_v1::{
    Action, Admission, AdmissionTarget, Caller, CallerAudience, CallerIssuer, Identity,
    IdentityError, bind_caller_audience,
};
use prism3d_identity::{ingress::VerifiedUser, sign_in::permissions};

/// Bind the same identity to the ingress settings routes and recorder.
pub struct Supervisor {
    issuer: CallerIssuer,
    audience: CallerAudience,
}

impl Supervisor {
    /// Create an installation-local authority for capture administration only.
    #[must_use]
    pub fn bind() -> Arc<Self> {
        let (issuer, audience) = bind_caller_audience();
        Arc::new(Self { issuer, audience })
    }

    pub(super) fn issue(&self, user: VerifiedUser) -> Caller {
        self.issuer.issue(user)
    }
}

type Decision<'a> = Pin<Box<dyn Future<Output = Result<Admission, IdentityError>> + Send + 'a>>;

impl Identity for Supervisor {
    fn admit<'a>(&'a self, _: &'a Caller, _: AdmissionTarget) -> Decision<'a> {
        Box::pin(std::future::ready(Err(IdentityError::Forbidden)))
    }

    fn authorize<'a>(&'a self, caller: &'a Caller, action: Action) -> Decision<'a> {
        Box::pin(async move {
            if action != Action::Administer {
                return Err(IdentityError::Forbidden);
            }
            let user = self.audience.evidence::<VerifiedUser>(caller)?;
            user.authorize(permissions::Action::Administer)
                .await
                .map_err(|status| match status {
                    StatusCode::SERVICE_UNAVAILABLE => IdentityError::Unavailable,
                    _ => IdentityError::Forbidden,
                })?;
            Ok(Admission::Profile(user.profile().into()))
        })
    }
}
