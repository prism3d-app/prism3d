use super::*;
use crate::sign_in::pairing::Purpose;
use chrono::{DateTime, Duration};

#[test]
fn a_full_review_cache_refuses_new_handles_until_a_slot_expires() {
    let now = DateTime::<Utc>::UNIX_EPOCH;
    let mut pending = HashMap::new();
    let review = |expires_at| Review {
        id: Uuid::new_v4(),
        code: "ABCD-2345".into(),
        purpose: Purpose::Session,
        origin: "https://workshop.invalid".into(),
        expires_at,
        approver: Uuid::new_v4(),
        challenge: None,
    };
    let first = now + Duration::seconds(1);
    let later = first + Duration::seconds(1);
    let expiring = Reviews::insert(&mut pending, review(first), now).unwrap();
    for _ in 1..128 {
        Reviews::insert(&mut pending, review(later), now).unwrap();
    }
    assert!(matches!(
        Reviews::insert(&mut pending, review(later), now),
        Err(ApiError::Status(StatusCode::TOO_MANY_REQUESTS))
    ));
    assert!(matches!(
        Reviews::insert(&mut pending, review(first), first),
        Err(ApiError::Status(StatusCode::GONE))
    ));
    assert!(!pending.contains_key(&expiring));
    Reviews::insert(&mut pending, review(later), first).unwrap();
    assert_eq!(pending.len(), 128);
}
