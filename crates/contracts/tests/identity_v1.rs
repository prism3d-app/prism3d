mod support;

use std::future::{Future, ready};
use std::pin::Pin;

use prism3d_contracts::host::identity_v1::{
    Action, AdmissionTarget, Caller, CallerAudience, CallerIssuer, Identity, IdentityError,
    JobControl, ProfileId, VERSION, bind_caller_audience,
};
use prism3d_contracts::machines::MachineId;
use uuid::Uuid;

use support::resolve;

#[derive(Clone, Copy)]
struct Session {
    profile: ProfileId,
    version: u64,
}

struct Host {
    audience: CallerAudience,
    available: bool,
    version: u64,
}

fn host() -> (CallerIssuer, Host) {
    let (issuer, audience) = bind_caller_audience();
    (
        issuer,
        Host {
            audience,
            available: true,
            version: 1,
        },
    )
}

fn session() -> Session {
    Session {
        profile: Uuid::from_u128(7).into(),
        version: 1,
    }
}

impl Host {
    fn verified(&self, caller: &Caller) -> Result<ProfileId, IdentityError> {
        let session = self.audience.evidence::<Session>(caller)?;
        if !self.available {
            return Err(IdentityError::Unavailable);
        }
        if self.version != session.version {
            return Err(IdentityError::NotAdmitted);
        }
        Ok(session.profile)
    }
}

impl Identity for Host {
    fn admit<'a>(
        &'a self,
        caller: &'a Caller,
        target: AdmissionTarget,
    ) -> Pin<Box<dyn Future<Output = Result<ProfileId, IdentityError>> + Send + 'a>> {
        Box::pin(ready(self.verified(caller).and_then(|profile| {
            match target {
                AdmissionTarget::Inventory | AdmissionTarget::Profile => Ok(profile),
                // The fixture has no Admin.
                AdmissionTarget::FilamentClients => Err(IdentityError::Forbidden),
            }
        })))
    }

    fn authorize<'a>(
        &'a self,
        caller: &'a Caller,
        action: Action,
    ) -> Pin<Box<dyn Future<Output = Result<ProfileId, IdentityError>> + Send + 'a>> {
        Box::pin(ready(self.verified(caller).and_then(|profile| {
            // This stand-in gives a profile access to its own records, not another
            // policy implementation or a claim about authorization in the app.
            if matches!(action, Action::ViewWorkshop)
                || matches!(action, Action::Personal { owner } if profile == owner)
            {
                Ok(profile)
            } else {
                Err(IdentityError::Forbidden)
            }
        })))
    }
}

#[test]
fn opaque_caller_is_bound_to_its_registered_audience_and_private_evidence() {
    let (issuer, host) = host();
    let who = session();
    let (other, _) = bind_caller_audience();
    for untrusted in [other.issue(who), issuer.issue(who.profile)] {
        assert_eq!(
            resolve(host.admit(&untrusted, AdmissionTarget::Inventory)),
            Err(IdentityError::NotAdmitted)
        );
    }
    assert_eq!(
        resolve(host.admit(&issuer.issue(who), AdmissionTarget::Profile)),
        Ok(who.profile)
    );
}

#[test]
fn inventory_requires_current_admission_and_does_not_grant_client_access() {
    let (issuer, mut host) = host();
    let user = issuer.issue(session());
    assert_eq!(
        resolve(host.admit(&user, AdmissionTarget::Inventory)),
        Ok(session().profile)
    );
    assert_eq!(
        resolve(host.admit(&user, AdmissionTarget::FilamentClients)),
        Err(IdentityError::Forbidden)
    );
    host.version = 2;
    assert_eq!(
        resolve(host.admit(&user, AdmissionTarget::Inventory)),
        Err(IdentityError::NotAdmitted)
    );
}

#[test]
fn permission_is_rechecked_and_an_outage_denies_access() {
    let (issuer, mut host) = host();
    let original = issuer.issue(session());
    let action = Action::Personal {
        owner: session().profile,
    };
    assert_eq!(
        resolve(host.authorize(&original, action)),
        Ok(session().profile)
    );
    let other = Action::Personal {
        owner: Uuid::from_u128(8).into(),
    };
    assert_eq!(
        resolve(host.authorize(&original, other)),
        Err(IdentityError::Forbidden)
    );
    host.available = false;
    assert_eq!(
        resolve(host.authorize(&original, action)),
        Err(IdentityError::Unavailable)
    );
    host.available = true;
    host.version = 2;
    assert_eq!(
        resolve(host.authorize(&original, action)),
        Err(IdentityError::NotAdmitted)
    );
}

#[test]
fn v1_public_decisions_are_exhaustive() {
    let host = host();
    let identity: &dyn Identity = &host.1;
    let operation = Action::Operate {
        machine: Uuid::from_u128(9).into(),
        job: JobControl::Observed,
    };
    let result = resolve(identity.authorize(&host.0.issue(session()), operation));
    assert_eq!(VERSION, 1_u16);
    assert_eq!(result, Err(IdentityError::Forbidden));
    let Action::Operate { machine, job } = operation else {
        panic!("fixture changed")
    };
    let _: MachineId = machine;
    match job {
        JobControl::Observed | JobControl::Idle => {}
        JobControl::SubmittedBy(owner) => {
            let _: ProfileId = owner;
        }
    }
    match operation {
        Action::Assign { machine } | Action::Operate { machine, job: _ } => {
            let _: MachineId = machine;
        }
        Action::Personal { owner } | Action::ManageRequest { submitter: owner } => {
            let _: ProfileId = owner;
        }
        Action::ViewWorkshop
        | Action::ViewProduction
        | Action::MaintainInventory
        | Action::Submit
        | Action::Administer => {}
    }
    match result {
        Err(IdentityError::NotAdmitted | IdentityError::Forbidden | IdentityError::Unavailable) => {
        }
        Ok(id) => {
            let _: ProfileId = id;
        }
    }
}
