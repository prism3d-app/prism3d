use prism3d_contracts::host::notification_attachments_v1::{Photo, VERSION};

#[test]
fn only_opted_in_bytes_within_the_v1_budget_are_candidates_for_upload() {
    assert_eq!(VERSION, 1);
    let bytes = vec![0; 2_097_153];
    assert_eq!(Photo::Off.bounded_jpeg(), None);
    assert_eq!(Photo::Unavailable.bounded_jpeg(), None);
    assert_eq!(Photo::OptedInJpeg(&bytes).bounded_jpeg(), None);
    let exact = &bytes[..2_097_152];
    assert_eq!(Photo::OptedInJpeg(exact).bounded_jpeg(), Some(exact));
}
