//! A release can offer a subset of an owner's existing assignments for new
//! allocations. Neither subjects nor initial locations come from the editor.

use std::{collections::HashMap, sync::Arc};

use prism3d_contracts::storage::objects_v1::{
    LocationId, Operation, OwnerGrant, StorageError,
    policies::{Catalog, Choice, PolicyRef},
};

use super::{LocalObjects, LocalRegistry, PolicyAssignment, PolicySubject};

struct Approved {
    objects: Arc<LocalObjects<Arc<LocalRegistry>>>,
    grant: Arc<OwnerGrant>,
    subjects: Vec<PolicySubject>,
}

impl LocalObjects<Arc<LocalRegistry>> {
    /// Restrict new placement choices to these owner-approved subjects.
    /// Re-read assignments on each use, including after withdrawal.
    #[must_use]
    pub fn policy_catalog(
        self: &Arc<Self>,
        grant: Arc<OwnerGrant>,
        subjects: Vec<PolicySubject>,
    ) -> Arc<dyn Catalog> {
        Arc::new(Approved {
            objects: self.clone(),
            grant,
            subjects,
        })
    }
}

impl Approved {
    async fn assignments(&self) -> Result<HashMap<PolicyRef, PolicyAssignment>, StorageError> {
        let mut approved = HashMap::new();
        for &subject in &self.subjects {
            if let Some(a) = self.objects.policy_assignment(&self.grant, subject).await? {
                let policy = PolicyRef {
                    id: a.policy.id,
                    revision: a.policy.revision,
                    approval: a.revision,
                };
                approved.insert(policy, a);
            }
        }
        Ok(approved)
    }

    async fn destination(&self, a: PolicyAssignment) -> Result<LocationId, StorageError> {
        let placement = self.objects.resolve_policy(&self.grant, a).await?;
        self.objects
            .check_location(&self.grant, placement.initial)
            .await?;
        Ok(placement.initial)
    }

    async fn lock(&self, policies: &[PolicyRef]) -> Result<Box<dyn Send>, StorageError> {
        let owner = self.objects.access.authorize(&self.grant)?;
        let mut available = self.assignments().await?;
        let mut selected = Vec::new();
        for policy in policies {
            let assignment = available.remove(policy).ok_or(StorageError::Conflict)?;
            self.destination(assignment).await?;
            selected.push(assignment);
        }
        self.objects
            .registry
            .store
            .hold_assignments(owner, &selected)
            .await
    }
}

impl Catalog for Approved {
    fn choices(&self) -> Operation<'_, Vec<Choice>> {
        Box::pin(async move {
            let mut choices = Vec::new();
            for (policy, assignment) in self.assignments().await? {
                let initial = match self.destination(assignment).await {
                    Ok(id) => id,
                    Err(
                        StorageError::Conflict
                        | StorageError::Unavailable
                        | StorageError::WrongRoot
                        | StorageError::Missing,
                    ) => continue,
                    Err(error) => return Err(error),
                };
                let rules = self.objects.policy_choices(&self.grant, initial).await?;
                choices.extend(
                    rules
                        .into_iter()
                        .find(|r| r.version == assignment.policy)
                        .map(|saved| Choice {
                            policy,
                            name: saved.name,
                        }),
                );
            }
            choices.sort_by(|a, b| a.name.cmp(&b.name));
            Ok(choices)
        })
    }

    fn hold<'a>(&'a self, policies: &'a [PolicyRef]) -> Operation<'a, Box<dyn Send>> {
        Box::pin(self.lock(policies))
    }

    fn initial(&self, policy: PolicyRef) -> Operation<'_, LocationId> {
        Box::pin(async move {
            let assignment = self
                .assignments()
                .await?
                .remove(&policy)
                .ok_or(StorageError::Conflict)?;
            let initial = self.destination(assignment).await?;
            // The probe can race a policy edit or withdrawal.
            self.objects.resolve_policy(&self.grant, assignment).await?;
            Ok(initial)
        })
    }
}
