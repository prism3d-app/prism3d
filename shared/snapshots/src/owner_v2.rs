//! Owner-only participant for releases that need the expanded roster.

use std::sync::Arc;

use prism3d_contracts::snapshot_owner_v2::{Action, Capture, Module, Owner, Scope, SnapshotOwner};
use prism3d_contracts::snapshots_v1::{
    Grant, History, Image, Operation, ScopeAccess, ScopeIssuer, SnapshotBytes, SnapshotError,
    SnapshotKey, bind_scope,
};

use crate::{Config, Database, Images, Schema};

/// Only the trusted release gets the issuer, never the installed rule worker.
pub struct Participant {
    pub owner: Owner,
    pub port: Arc<dyn SnapshotOwner>,
    pub issuer: ScopeIssuer<Scope>,
}

impl Database {
    /// Make a new audience. Never reuse proofs from an earlier process.
    #[must_use]
    pub fn participant_v2(
        self,
        config: Config,
        schema: Schema<Module>,
        history: History,
    ) -> Participant {
        let owner = Owner {
            module: schema.module,
            namespace: config.namespace,
        };
        let (issuer, access) = bind_scope();
        let port = Arc::new(Port {
            owner,
            access,
            history,
            images: Images {
                database: self,
                config,
                schema,
                io: Arc::default(),
            },
        });
        Participant {
            owner,
            port,
            issuer,
        }
    }
}

struct Port {
    owner: Owner,
    history: History,
    access: ScopeAccess<Scope>,
    images: Images,
}

impl Port {
    fn admit(
        &self,
        grant: &Grant<Scope>,
        key: SnapshotKey,
        action: Action,
    ) -> Result<(), SnapshotError> {
        self.access
            .authorize(grant, &self.owner.scope(key, action))?;
        key.check_history(self.history)
    }
}

impl SnapshotOwner for Port {
    fn capture<'a>(&'a self, grant: &'a Grant<Scope>, key: SnapshotKey) -> Operation<'a, Capture> {
        Box::pin(async move {
            self.admit(grant, key, Action::Capture)?;
            let (image, objects) = self.images.capture(key).await?;
            Ok(Capture {
                key,
                owner: self.owner,
                image,
                objects,
                requirements: self.images.config.requirements.clone(),
            })
        })
    }

    fn open<'a>(
        &'a self,
        grant: &'a Grant<Scope>,
        key: SnapshotKey,
        image: Image,
    ) -> Operation<'a, Box<dyn SnapshotBytes>> {
        Box::pin(async move {
            self.admit(grant, key, Action::Open(image))?;
            self.images.files(key).await.open(image).await
        })
    }

    fn release<'a>(&'a self, grant: &'a Grant<Scope>, key: SnapshotKey) -> Operation<'a, ()> {
        Box::pin(async move {
            self.admit(grant, key, Action::Release)?;
            self.images.files(key).await.release().await
        })
    }
}
