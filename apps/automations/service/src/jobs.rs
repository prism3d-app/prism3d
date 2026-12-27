//! Release adapter for terminal jobs only. The release must also check the
//! destination and keep the originating Host hold through the operation.

use std::sync::Arc;

use prism3d_contracts::{
    automations_v1::{Error, Evidence, Fact, FactId, Operation, Problem, Rule, Status},
    host::automation_access_v1::{AdminHold, RunHold},
    machines::automation_jobs_v1::{self as jobs, ReadError},
};

use crate::ports::{Feed, FeedId, Generation, Input, Position, Records};

/// Machines registration for a release that installs both owners.
pub struct Jobs {
    owner: Arc<dyn jobs::Jobs>,
    grant: jobs::Grant,
}

impl Jobs {
    /// Bind once at startup. Never give this adapter to a browser.
    pub fn new(owner: Arc<dyn jobs::Jobs>, grant: jobs::Grant) -> Self {
        Self { owner, grant }
    }

    /// Obtain the job checks for one `Access::admin` operation.
    /// # Errors
    /// Refuse a foreign registration or principal.
    pub fn admin(&self, hold: &AdminHold) -> Result<Administration, Error> {
        Ok(Administration(
            self.owner.administer(&self.grant, hold).map_err(problem)?,
        ))
    }

    /// Bind `Execution::input` only to the original enabler's exact revision.
    /// # Errors
    /// Report revoked, missing, unavailable or divergent inputs.
    pub async fn execution(&self, hold: &RunHold) -> Result<Input, Error> {
        input(self.owner.execution(&self.grant, hold).await)
    }
}

/// Retain only in the request's `Admin`, alongside destination checks.
pub struct Administration(Box<dyn jobs::Administration>);

impl Administration {
    /// Check a current or historical reference.
    /// # Errors
    /// Refuse unauthorized or foreign scope.
    pub fn visible(&self, rule: Rule) -> Result<(), Error> {
        self.0.visible(rule).map_err(problem)?;
        Ok(())
    }

    /// Verify and fence the live resource for enablement or preview.
    /// # Errors
    /// Fail closed if the configured machine or recovery history is missing.
    pub async fn input(&self, status: Status) -> Result<Input, Error> {
        input(self.0.input(status).await)
    }
}

fn input(result: Result<Option<Box<dyn jobs::Feed>>, ReadError>) -> Result<Input, Error> {
    let port = result.map_err(problem)?.ok_or(Problem::Missing)?;
    let tail = port.tail();
    if tail.version != jobs::VERSION {
        return Err(Problem::Gap.into());
    }
    Ok(Input::Records {
        feed: Feed {
            source: FeedId(tail.history.source.into()),
            timeline: Generation(tail.history.generation.into()),
        },
        tail: Position(tail.position),
        port: Box::new(Reader { port, tail }),
    })
}

struct Reader {
    port: Box<dyn jobs::Feed>,
    tail: jobs::Cursor,
}

impl Records for Reader {
    fn next(&self, after: Position) -> Operation<'_, Option<(Position, Fact)>> {
        Box::pin(async move {
            let cursor = jobs::Cursor {
                position: after.0,
                ..self.tail
            };
            let next = self.port.next(cursor).await.map_err(problem)?;
            match next {
                Some(job)
                    if job.position <= self.tail.position
                        && Some(job.position) == after.0.checked_add(1) =>
                {
                    Ok(Some((
                        Position(job.position),
                        Fact {
                            id: FactId(job.job.into()),
                            revision: job.revision,
                            at: job.at,
                            evidence: Evidence::Job(job.outcome),
                        },
                    )))
                }
                None if after.0 == self.tail.position => Ok(None),
                _ => Err(Problem::Gap.into()),
            }
        })
    }
}

fn problem(error: ReadError) -> Problem {
    match error {
        ReadError::Forbidden => Problem::Revoked,
        ReadError::Unavailable => Problem::Unavailable,
        ReadError::DifferentHistory
        | ReadError::CursorExpired
        | ReadError::InvalidHistory
        | ReadError::UnsupportedCursorVersion(_)
        | ReadError::UnsupportedRecordVersion(_) => Problem::Gap,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use prism3d_contracts::automations_v1::Outcome;
    use std::num::NonZeroU64;
    use uuid::Uuid;

    struct Broken(jobs::Cursor, Option<jobs::Terminal>);

    impl jobs::Feed for Broken {
        fn tail(&self) -> jobs::Cursor {
            self.0
        }

        fn next(&self, _: jobs::Cursor) -> jobs::Read<'_, Option<jobs::Terminal>> {
            Box::pin(async { Ok(self.1) })
        }
    }

    #[tokio::test]
    async fn the_adapter_rejects_an_unversioned_or_discontinuous_owner_reply() {
        let tail = jobs::Cursor {
            version: 1,
            history: jobs::History {
                source: Uuid::from_u128(1).into(),
                generation: Uuid::from_u128(2).into(),
            },
            position: 2,
        };
        let unversioned = Broken(jobs::Cursor { version: 0, ..tail }, None);
        assert!(matches!(
            input(Ok(Some(Box::new(unversioned)))),
            Err(Error::Dependency(Problem::Gap))
        ));
        let fact = jobs::Terminal {
            position: 2,
            job: Uuid::from_u128(3).into(),
            revision: NonZeroU64::MIN,
            outcome: Outcome::Failed,
            at: chrono::DateTime::UNIX_EPOCH,
        };
        for reply in [None, Some(fact)] {
            let Input::Records { port, .. } =
                input(Ok(Some(Box::new(Broken(tail, reply))))).unwrap()
            else {
                panic!("expected a record feed");
            };
            assert!(matches!(
                port.next(Position(0)).await,
                Err(Error::Dependency(Problem::Gap))
            ));
        }
        assert_eq!(problem(ReadError::Forbidden), Problem::Revoked);
        assert_eq!(problem(ReadError::Unavailable), Problem::Unavailable);
        assert_eq!(problem(ReadError::DifferentHistory), Problem::Gap);
    }
}
