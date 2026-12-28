use super::*;

fn span(y: i32, start: i32, end: i32) -> Span {
    Span {
        y: Microns(y),
        start: Microns(start),
        end: Microns(end),
    }
}

#[test]
fn gaps_and_missing_rows_below_remove_only_the_unbacked_parts_of_strokes() {
    let lower = [span(-1000, 0, 500), span(0, 0, 1000), span(0, 1500, 2400)];
    let upper = [
        span(0, -100, 2200),
        span(0, 2300, 2600),
        span(1000, 0, 3000),
    ];
    assert_eq!(
        stacked(&upper, &lower),
        Ok(vec![
            span(0, 0, 1000),
            span(0, 1500, 2200),
            span(0, 2300, 2400)
        ])
    );
}
