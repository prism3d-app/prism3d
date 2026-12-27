//! Real Storage grant and approved subjects, independent of the recorder.

use std::sync::Arc;

use prism3d_contracts::{
    host::identity_v1::{Caller, Identity},
    observations::{
        capture_v1::{
            Profile, Settings,
            archives::{Channel, Edit, Outcome, Rule},
        },
        measurements_v1::BindingScope,
    },
    storage::objects_v1::{
        LocationId, OwnerGrant, bind_owner,
        policies::{Catalog, PolicyRef},
    },
};
use prism3d_storage::registry::{
    LocalObjects, LocalRegistry, PlacementPolicy, PolicyAssignment, PolicySubject,
};
use uuid::Uuid;

pub const SUBJECT: PolicySubject = PolicySubject(Uuid::from_u128(305));

pub struct Placement {
    pub registry: Arc<LocalRegistry>,
    pub objects: Arc<LocalObjects<Arc<LocalRegistry>>>,
    pub grant: Arc<OwnerGrant>,
}

impl Placement {
    pub fn new(registry: Arc<LocalRegistry>) -> Self {
        let (grant, access) = bind_owner(Uuid::from_u128(302).into());
        Self {
            objects: Arc::new(registry.owned_objects(access)),
            registry,
            grant: Arc::new(grant),
        }
    }

    pub fn catalog(&self) -> Arc<dyn Catalog> {
        self.objects
            .policy_catalog(self.grant.clone(), vec![SUBJECT])
    }

    pub async fn approve(
        &self,
        identity: &dyn Identity,
        caller: &Caller,
        initial: LocationId,
    ) -> PolicyAssignment {
        let placement = PlacementPolicy {
            initial,
            transition: None,
        };
        let saved = self
            .registry
            .admin(identity)
            .save_policy(caller, None, "Approved", placement)
            .await
            .unwrap();
        self.objects
            .assign_policy(&self.grant, SUBJECT, None, saved.version)
            .await
            .unwrap()
    }
}

pub fn reference(assignment: PolicyAssignment) -> PolicyRef {
    PolicyRef {
        id: assignment.policy.id,
        revision: assignment.policy.revision,
        approval: assignment.revision,
    }
}

pub fn configure(
    mut edit: Settings,
    scope: BindingScope,
    policy: PolicyRef,
    outcomes: Vec<Outcome>,
    limit: u32,
) -> Edit {
    let profile = Uuid::from_u128(304).into();
    edit.configuration.profiles.insert(
        profile,
        Profile {
            name: "Sessions".into(),
            schedule: Default::default(),
        },
    );
    edit.configuration
        .assignments
        .insert(scope.series.into(), profile);
    Edit {
        settings: edit,
        archives: Some(vec![Rule {
            profile,
            target: scope.resource.into(),
            channels: vec![Channel::for_scope(scope).unwrap()],
            outcomes,
            retention_days: Some(7.try_into().unwrap()),
            max_records: limit.try_into().unwrap(),
            policy,
        }]),
    }
}
