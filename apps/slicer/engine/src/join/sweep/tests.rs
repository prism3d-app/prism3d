use super::{Segment, bound_crossings, count_crossings};
use crate::{Microns, Point};

fn edge((x0, y0): (i32, i32), (x1, y1): (i32, i32)) -> Segment {
    Segment {
        from: Point {
            x: Microns(x0),
            y: Microns(y0),
        },
        to: Point {
            x: Microns(x1),
            y: Microns(y1),
        },
    }
}

#[test]
fn overlapping_boxes_and_contacts_count_once_without_changing_the_pass_or_fail_check() {
    let edges = [
        edge((0, 0), (10, 10)),
        edge((0, 0), (10, 10)),
        edge((10, 10), (20, 20)),
        edge((0, 11), (9, 18)),
    ];
    assert_eq!(count_crossings(&edges), Ok(3));
    assert_eq!(bound_crossings(&edges), Ok(()));
}
