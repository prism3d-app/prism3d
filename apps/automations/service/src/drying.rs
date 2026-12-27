//! Filament input adapter. The release separately validates the exact
//! destination and keeps the Host hold through commit, disclosure or send.

use std::sync::Arc;

use prism3d_contracts::{
    automations_v1::{Error, Evidence, Fact, FactId, Operation, Problem, Rule, Status},
    filament::completions_v1::{Completions, Cursor, Error as Refusal, Grant, Interactive, Replay},
    host::automation_access_v1::{AdminHold, RunHold},
};

use crate::ports::{Feed, FeedId, Generation, Input, Position, Records};

/// Give only the trusted release these paired registration halves.
pub struct Drying {
    owner: Arc<dyn Completions>,
    grant: Grant,
}

impl Drying {
    /// Register one Filament owner, not a browser-facing read port.
    #[must_use]
    pub fn new(owner: Arc<dyn Completions>, grant: Grant) -> Self {
        Self { owner, grant }
    }

    /// Keep the result private to `Access::admin`'s request object.
    /// # Errors
    /// Refuses an unregistered or unverified request.
    pub fn admin(&self, hold: &AdminHold) -> Result<Administration, Error> {
        Ok(Administration(
            self.owner.admin(&self.grant, hold).map_err(problem)?,
        ))
    }

    /// Bind the input to the original enabler's exact rule revision.
    /// # Errors
    /// Refuses stale or unavailable authority, place or history.
    pub async fn execution(&self, hold: &RunHold) -> Result<Input, Error> {
        Ok(input(
            self.owner
                .execution(&self.grant, hold)
                .await
                .map_err(problem)?,
        ))
    }
}

/// Request-local Filament checks, valid only under the Host Admin hold.
pub struct Administration(Box<dyn Interactive>);

impl Administration {
    /// Check historical visibility independently of live availability.
    /// # Errors
    /// Refuses an inaccessible reference.
    pub fn visible(&self, rule: Rule) -> Result<(), Error> {
        self.0.visible(rule).map_err(problem)
    }

    /// Obtain the verified activation or preview boundary.
    /// # Errors
    /// Refuses missing or unverifiable dryers.
    pub async fn input(&self, status: Status) -> Result<Input, Error> {
        Ok(input(self.0.open(status).await.map_err(problem)?))
    }
}

struct Sessions {
    lease: Box<dyn Replay>,
    tail: Cursor,
}

fn input(lease: Box<dyn Replay>) -> Input {
    let tail = lease.tail();
    Input::Records {
        feed: Feed {
            source: FeedId(tail.source.into()),
            timeline: Generation(tail.generation.into()),
        },
        tail: Position(tail.position),
        port: Box::new(Sessions { lease, tail }),
    }
}

impl Records for Sessions {
    fn next(&self, after: Position) -> Operation<'_, Option<(Position, Fact)>> {
        Box::pin(async move {
            let cursor = Cursor {
                position: after.0,
                ..self.tail
            };
            Ok(self
                .lease
                .next(cursor)
                .await
                .map_err(problem)?
                .map(|completion| {
                    let fact = Fact {
                        id: FactId(completion.session.into()),
                        revision: completion.revision,
                        at: completion.ended_at,
                        evidence: Evidence::DryingCompleted,
                    };
                    (Position(completion.position.get()), fact)
                }))
        })
    }
}

fn problem(error: Refusal) -> Error {
    match error {
        Refusal::Forbidden => Problem::Revoked,
        Refusal::Missing => Problem::Missing,
        Refusal::Unavailable => Problem::Unavailable,
        Refusal::Expired | Refusal::Divergent | Refusal::Gap => Problem::Gap,
    }
    .into()
}
