//! Compile a release client against just the public contract.

use prism3d_contracts::{
    automations_v1::{Outcome, Rule, Status},
    host::automation_access_v1::{AdminHold, RunHold},
    machines::automation_jobs_v1::{
        Administration, Cursor, Feed, Grant, History, Jobs, Read, ReadError, ReplayWindow,
        Terminal, VERSION, bind,
    },
};
use uuid::Uuid;

#[test]
fn a_release_pair_is_not_authority_in_another_registration() {
    let (grant, verifier) = bind();
    assert_eq!(verifier.authorize(&grant), Ok(()));
    assert_eq!(verifier.authorize(&bind().0), Err(ReadError::Forbidden));
}

#[test]
fn the_checkpoint_covers_one_committed_history_not_the_whole_installation() {
    assert_eq!(VERSION, 1);
    let history = History {
        source: Uuid::from_u128(1).into(),
        generation: Uuid::from_u128(2).into(),
    };
    let window = ReplayWindow {
        history,
        floor: 4,
        tail: 9,
    };
    let cursor = Cursor {
        version: 1,
        history,
        position: 4,
    };
    assert_eq!(window.resume_after(Some(cursor)), Ok(4));
    assert_eq!(window.resume_after(None), Err(ReadError::CursorExpired));
    let other = History {
        source: Uuid::from_u128(3).into(),
        ..history
    };
    assert_eq!(
        window.resume_after(Some(Cursor {
            history: other,
            ..cursor
        })),
        Err(ReadError::DifferentHistory)
    );
}

#[test]
fn only_a_redacted_terminal_can_cross_the_object_safe_feed() {
    type Open<'a> = Read<'a, Option<Box<dyn Feed>>>;
    type Execution = for<'a> fn(&'a dyn Jobs, &'a Grant, &'a RunHold) -> Open<'a>;
    type Admin = fn(&dyn Jobs, &Grant, &AdminHold) -> Result<Box<dyn Administration>, ReadError>;
    type Next = for<'a> fn(&'a dyn Feed, Cursor) -> Read<'a, Option<Terminal>>;
    let _: Execution = |jobs, grant, run| jobs.execution(grant, run);
    let _: Admin = |jobs, grant, hold| jobs.administer(grant, hold);
    let _: fn(&dyn Administration, Rule) -> Result<(), ReadError> =
        |admin, rule| admin.visible(rule);
    let _: fn(&dyn Administration, Status) -> Open<'_> = |admin, status| admin.input(status);
    let _: Next = |feed, after| feed.next(after);
    let _: fn(&dyn Feed) -> Cursor = |feed| feed.tail();
    let fact = Terminal {
        position: 6,
        job: Uuid::from_u128(7).into(),
        revision: std::num::NonZeroU64::MIN,
        outcome: Outcome::Stopped,
        at: chrono::DateTime::UNIX_EPOCH,
    };
    let Terminal {
        position,
        job,
        revision,
        outcome,
        at,
    } = fact;
    assert_eq!(position, 6_u64);
    assert_eq!(Uuid::from(job).as_u128(), 7);
    assert_eq!(revision.get(), 1_u64);
    assert_eq!(outcome, Outcome::Stopped);
    assert_eq!(at.timestamp(), 0);
}
