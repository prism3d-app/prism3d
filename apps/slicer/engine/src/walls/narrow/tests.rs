use super::*;
use std::task::{Context, Poll, Waker};

fn at(y: i32) -> Point {
    Point {
        x: Microns(0),
        y: Microns(y),
    }
}

#[test]
fn repeated_layers_extend_every_kind_at_the_same_position() {
    let mut details = Details::new(Microns(100));
    let mut budget = Budget {
        layer: 1,
        ..Budget::default()
    };
    let mut current = Reports::new();
    for kind in [
        DetailChange::Widened,
        DetailChange::Incomplete,
        DetailChange::Widened,
    ] {
        details
            .record(&mut budget, at(100), kind, &mut current)
            .unwrap();
    }
    details.previous = current;
    details.repeat(2, &mut budget).unwrap();
    budget.layer = 3;
    let mut next = Reports::new();
    for kind in [DetailChange::Incomplete, DetailChange::Widened] {
        details
            .record(&mut budget, at(130), kind, &mut next)
            .unwrap();
    }
    assert_eq!(next.len(), 2);
    let changes = details.finish();
    assert_eq!(changes.len(), 2);
    assert!(
        changes
            .iter()
            .all(|d| d.first_layer == 1 && d.last_layer == 3)
    );
}

#[test]
fn a_dense_column_of_previous_reports_is_charged_to_the_current_layer() {
    let mut details = Details::new(Microns(100));
    let kind = DetailChange::Widened;
    let mut budget = Budget {
        layer: 2,
        work: super::super::MAX_WORK - 1,
        ..Budget::default()
    };
    details.previous.insert((kind, at(10)), 0);
    details.previous.insert((kind, at(20)), 1);
    assert_eq!(
        details.continuation(at(15), kind, &mut budget),
        Err(WallError::ComplexLayer(2))
    );
}

#[test]
fn cancellation_during_resolution_aborts_the_final_layer() {
    let mut details = Details::new(Microns(100));
    let mut budget = Budget {
        layer: 1,
        ..Budget::default()
    };
    let mut output = vec![];
    let mut stop = async |_| ControlFlow::Break(());
    let mut work = Work {
        budget: &mut budget,
        progress: Progress::Layers { done: 0, total: 1 },
        checkpoint: &mut stop,
    };
    let candidates = (0..1200)
        .map(|i| Candidate::omit(0, at(i), DetailChange::BelowMinimum))
        .collect();
    let mut future = std::pin::pin!(details.resolve(candidates, &[], &mut output, &mut work));
    assert_eq!(
        future
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop())),
        Poll::Ready(Err(WallError::Cancelled))
    );
}
