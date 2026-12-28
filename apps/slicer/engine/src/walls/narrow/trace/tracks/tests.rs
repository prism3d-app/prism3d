use super::*;

fn span(t: i32, settings: WallSettings) -> Span {
    let p = Point {
        x: Microns(0),
        y: Microns(0),
    };
    let width = Microns(t);
    Span {
        from: p,
        to: p,
        width,
        opposing: true,
        tip: false,
        count: settings.lines(width),
    }
}

#[test]
fn held_counts_redistribute_the_actual_width_and_change_at_the_limit() {
    let settings = WallSettings::try_new(Microns(400), Microns(420), 2).unwrap();
    let mut spans = [1000, 1051, 1119, 1121, 1049, 1019, 679, 680].map(|t| span(t, settings));
    hold_count(spans.iter_mut(), 2, settings);
    assert_eq!(spans.map(|s| s.count), [2, 2, 2, 3, 3, 2, 1, 2]);
    for s in spans {
        let pack = Pack::new(s.width, s.count, settings);
        let widths = (0..s.count).map(|i| pack.line(i).0.0);
        assert!(widths.clone().all(|w| (340..=679).contains(&w)));
        assert_eq!(widths.sum::<i32>(), s.width.0);
    }
}

#[test]
fn a_neck_between_two_shoulders_chooses_the_same_counts_in_both_directions() {
    let settings = WallSettings::try_new(Microns(400), Microns(420), 2).unwrap();
    let mut chain = [1090, 1055, 1000, 680, 990, 1070, 1090].map(|t| span(t, settings));
    let mut reverse = chain;
    reverse.reverse();
    stabilize(&mut chain, 1, 1, settings);
    stabilize(&mut reverse, 1, 1, settings);
    reverse.reverse();
    assert_eq!(chain.map(|s| s.count), [2; 7]);
    assert_eq!(chain.map(|s| s.count), reverse.map(|s| s.count));
}
