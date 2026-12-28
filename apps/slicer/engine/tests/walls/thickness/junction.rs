//! One local balance at each six-way junction, independent of the frame.

use super::{
    Microns, Point, Region, ToPrimitive, WallLayer, WallSettings, layer, measure, plan, point,
};

fn xy(x: f64, y: f64) -> Point {
    point(x.round().to_i32().unwrap(), y.round().to_i32().unwrap())
}

fn triangle(x: f64, y: f64, h: f64, flip: f64) -> Vec<Point> {
    // A line 300 µm inside each side of an equilateral cell.
    let inset = 300. * 3f64.sqrt();
    let mut hole = vec![
        xy(x + inset, y + flip * 300.),
        xy(x + 6000., y + flip * (h - 600.)),
        xy(x + 12000. - inset, y + flip * 300.),
    ];
    if flip < 0. {
        hole.reverse();
    }
    hole
}

fn lattice(n: i32) -> Region {
    let h = 6000. * 3f64.sqrt();
    let mut holes = Vec::new();
    for row in 0..n {
        for col in 0..n {
            let (x, y) = (f64::from(2 * col + row) * 6000., f64::from(row) * h);
            holes.push(triangle(x, y, h, 1.));
            holes.push(triangle(x + 6000., y + h, h, -1.));
        }
    }
    let (w, y) = (12000. * f64::from(n), h * f64::from(n));
    Region {
        boundary: vec![
            xy(-2040., -1200.),
            xy(w + 720., -1200.),
            xy(1.5 * w + 2040., y + 1200.),
            xy(w / 2. - 720., y + 1200.),
        ],
        holes,
    }
}

// Length of the intersection of the segment with a disc centred on p.
fn inside(a: Point, b: Point, p: Point, r: f64) -> f64 {
    let dx = f64::from(b.x.0 - a.x.0);
    let dy = f64::from(b.y.0 - a.y.0);
    let len = dx.hypot(dy);
    if len == 0. {
        return 0.;
    }
    let x = f64::from(p.x.0 - a.x.0);
    let y = f64::from(p.y.0 - a.y.0);
    let projection = (x * dx + y * dy) / len;
    let half = (r * r - ((x * dy - y * dx) / len).powi(2)).max(0.).sqrt();
    (projection + half).clamp(0., len) - (projection - half).clamp(0., len)
}

fn passes_at(walls: &WallLayer, p: Point) -> usize {
    walls
        .walls
        .iter()
        .filter(|line| {
            line.segments()
                .any(|(a, b, w)| inside(a, b, p, 0.5 * f64::from(w.0)) > 0.)
        })
        .count()
}

// A missing arm and an equally long duplicated arm balance in total.
// Check each sector independently, including both edges of the strip.
fn sectors(walls: &WallLayer, centre: Point) {
    for arm in 0..6 {
        let (s, c) = (f64::from(arm) * std::f64::consts::FRAC_PI_3).sin_cos();
        for along in [650., 1000., 1800.] {
            for across in [-250., 0., 250.] {
                let p = xy(
                    f64::from(centre.x.0) + along * c - across * s,
                    f64::from(centre.y.0) + along * s + across * c,
                );
                let passes = passes_at(walls, p);
                assert_eq!(passes, 1, "junction {centre:?} sector {arm} at {p:?}");
            }
        }
    }
}

#[test]
fn branches_share_material_at_every_six_way_junction() {
    let part = lattice(8);
    let settings = WallSettings::try_new(Microns(400), Microns(420), 2).unwrap();
    let input = [layer(vec![part])];
    let output = plan(&input, settings).unwrap();
    assert!(output.details.is_empty());
    let walls = &output.layers[0];
    let balance = measure(&input[0].regions[0], walls);
    eprintln!("triangular lattice: {balance:?}");
    // Six equal sectors: discount the two triangular overlaps at each
    // arm's base. Measure deposited lengths to exactly 2 mm on each ray.
    let expected = 6. * 600. * (2000. - 150. * 3f64.sqrt());
    let mut low = f64::INFINITY;
    let mut high = 0.0_f64;
    for i in 1..8 {
        for j in 1..8 {
            let p = xy(
                f64::from(2 * i + j) * 6000.,
                f64::from(j) * 6000. * 3f64.sqrt(),
            );
            sectors(walls, p);
            let area = walls
                .walls
                .iter()
                .flat_map(|w| w.segments())
                .map(|(a, b, w)| {
                    assert!((340..680).contains(&w.0));
                    inside(a, b, p, 2000.) * f64::from(w.0)
                })
                .sum::<f64>();
            low = low.min(area / expected);
            high = high.max(area / expected);
        }
    }
    eprintln!("49 junctions: {:.3}–{:.3}%", low * 100., high * 100.);
    assert!(low >= 0.97 && high <= 1.03);
    assert!((0.97..=1.03).contains(&balance.material));
}
