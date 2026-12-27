use super::*;
use crate::archive::{Outcome, Session};
use prism3d_contracts::observations::measurements_v1::{Capability, Reading, Resource, Series};

fn dense(rows: impl Iterator<Item = u128>) -> Result<Sealed, ArchiveError> {
    let place = Uuid::from_u128(1).into();
    let series = Series {
        source: Uuid::from_u128(2).into(),
        generation: Uuid::from_u128(3).into(),
        device: Uuid::from_u128(4).into(),
        channel: Uuid::from_u128(5).into(),
        capability: Capability::Power,
    };
    let binding = BindingScope {
        resource: Resource::Place(place),
        revision: Uuid::from_u128(6).into(),
        series,
        from: DateTime::from_timestamp(0, 0).unwrap(),
        until: None,
    };
    let plan = Plan {
        session: Session::drying(Uuid::from_u128(7), place),
        outcome: Outcome::Succeeded,
        expires_at: None,
        location: Uuid::from_u128(8).into(),
        frames: vec![],
        gaps: vec![],
    };
    let start = DateTime::from_timestamp(10, 0).unwrap();
    let rows = rows
        .map(|n| Observation {
            series,
            id: Uuid::from_u128(n).into(),
            observed_at: start,
            reading: Reading::Unavailable,
        })
        .collect();
    encode(
        Uuid::from_u128(9),
        start,
        start + TimeDelta::minutes(5),
        plan,
        vec![(binding, rows)],
    )
}

#[test]
fn ties_split_without_dropping_the_remainder_or_reusing_an_id() {
    let sealed = dense(1..=4097).unwrap();
    let frames = &sealed.plan.frames;
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0].key.range, frames[1].key.range);
    let ids = frames
        .iter()
        .zip(&sealed.chunks)
        .flat_map(|(frame, chunk)| Chunk::decode(frame.key, frame.content, chunk.bytes()).unwrap())
        .map(|row| Uuid::from(row.id).as_u128());
    assert!(ids.eq(1..=4097));
    assert!(matches!(
        dense((1..=4096).chain([1])),
        Err(ArchiveError::Chunk(ChunkError::InvalidRecord))
    ));
}
