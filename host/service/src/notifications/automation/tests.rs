use uuid::Uuid;

use super::*;

#[test]
fn only_the_bound_trigger_can_render_a_fixed_message() {
    let job = |outcome| Trigger::Job {
        machine: rules::Machine(Uuid::new_v4()),
        outcome,
    };
    for (outcome, text) in [
        (
            Outcome::Finished,
            "Prism3D: An automation matched a finished job.",
        ),
        (
            Outcome::Failed,
            "Prism3D: An automation matched a failed job.",
        ),
        (
            Outcome::Stopped,
            "Prism3D: An automation matched a stopped job.",
        ),
    ] {
        assert_eq!(message(job(None), Evidence::Job(outcome)), Some(text));
    }
    assert_eq!(
        message(job(Some(Outcome::Failed)), Evidence::Job(Outcome::Finished)),
        None
    );
    assert_eq!(message(job(None), Evidence::Unknown), None);
    assert_eq!(message(job(None), Evidence::DryingCompleted), None);
}

#[test]
fn host_refusals_and_known_or_uncertain_delivery_do_not_collapse_into_success() {
    for (host, problem, error) in [
        (Error::Changed, Problem::Missing, Problem::Missing.into()),
        (Error::Disabled, Problem::Missing, Problem::Missing.into()),
        (Error::Forbidden, Problem::Revoked, rules::Error::Forbidden),
        (Error::Invalid, Problem::Gap, rules::Error::Invalid),
        (
            Error::LedgerFull,
            Problem::JournalFull,
            Problem::JournalFull.into(),
        ),
    ] {
        assert_eq!(delivery_outcome(Err(host)), Err(problem));
        assert_eq!(refusal(host), error);
    }
    assert_eq!(refusal(Error::Unavailable), Problem::Unavailable.into());
    assert_eq!(
        delivery_outcome(Err(Error::Unavailable)),
        Ok(OutcomeOfDelivery::Uncertain)
    );
    for (host, recorded) in [
        (Receipt::Delivered, OutcomeOfDelivery::Delivered),
        (Receipt::Failed, OutcomeOfDelivery::Failed),
        (Receipt::Uncertain, OutcomeOfDelivery::Uncertain),
    ] {
        assert_eq!(delivery_outcome(Ok(host)), Ok(recorded));
    }
}
