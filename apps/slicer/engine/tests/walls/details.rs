use super::{
    DetailChange, Microns, Region, WallSettings, layer, plan, point, rectangle, rib, settings,
};

fn extension(root: i32, tip: i32) -> Region {
    let mut body = rib(0, 0, 5000);
    body.boundary.splice(
        2..2,
        [
            point(5000, 2000),
            point(15000, 2000),
            point(15000, 2000 + tip),
            point(5000, 2000 + root),
        ],
    );
    body
}

#[test]
fn attached_features_at_custom_thresholds_survive_rounding_cleanup() {
    let options = settings().with_thresholds(Microns(1), Microns(1)).unwrap();
    let result = plan(&[layer(vec![extension(3, 3)])], options).unwrap();
    assert!(
        result.layers[0]
            .walls
            .iter()
            .flat_map(|w| w.path.points())
            .any(|p| p.x.0 > 14900),
        "{:?}",
        result.details
    );
}

#[test]
fn a_final_checkpoint_can_cancel_after_detail_resolution() {
    use super::{ControlFlow, Progress, WallError, run, walls};
    let input = [layer(vec![rib(0, 0, 150)])];
    let result = run(walls(&input, settings(), async |progress| {
        if matches!(progress, Progress::Layers { done: 1, total: 1 }) {
            ControlFlow::Break(())
        } else {
            ControlFlow::Continue(())
        }
    }));
    assert_eq!(result, Err(WallError::Cancelled));
}

#[test]
fn a_widened_taper_meets_its_original_width_at_the_same_point() {
    let result = plan(&[layer(vec![extension(500, 180)])], settings()).unwrap();
    assert_eq!(
        result.details.iter().map(|d| d.change).collect::<Vec<_>>(),
        [DetailChange::Widened]
    );
    let line = result.layers[0]
        .walls
        .iter()
        .find(|w| w.path.points().iter().any(|p| p.x.0 > 14800))
        .unwrap();
    assert!(line.widths.contains(&Microns(340)));
    assert!(line.widths.iter().any(|w| w.0 > 450));
}

#[test]
fn the_mean_width_of_a_large_frame_does_not_hide_a_fin() {
    let mut hole = rectangle(600, 600, 98800);
    hole.reverse();
    let mut frame = Region {
        boundary: rectangle(0, 0, 100000).to_vec(),
        holes: vec![hole.to_vec()],
    };
    frame.boundary.splice(
        2..2,
        [
            point(100000, 50000),
            point(101000, 50000),
            point(101000, 50200),
            point(100000, 50200),
        ],
    );
    let result = plan(&[layer(vec![frame])], settings()).unwrap();
    assert!(
        result.layers[0]
            .walls
            .iter()
            .flat_map(|w| w.path.points())
            .any(|p| p.x.0 > 100750),
        "{:?}",
        result.details
    );
    assert_eq!(result.details[0].change, DetailChange::Widened);
}

#[test]
fn a_large_nozzle_can_need_three_lines_before_the_nearest_count_changes() {
    let options = WallSettings::try_new(Microns(2000), Microns(4000), 2).unwrap();
    let mut part = rib(0, 0, 8500);
    part.boundary[1].x = Microns(80000);
    part.boundary[2].x = Microns(80000);
    let result = plan(&[layer(vec![part])], options).unwrap();
    assert!(result.details.is_empty());
    let mut widths: Vec<_> = result.layers[0]
        .walls
        .iter()
        .flat_map(|w| w.segments())
        .filter_map(|(a, b, w)| (a.x.0.abs_diff(b.x.0) > 60000).then_some(w.0))
        .collect();
    widths.sort_unstable();
    assert_eq!(widths, [1700, 3400, 3400]);
}
