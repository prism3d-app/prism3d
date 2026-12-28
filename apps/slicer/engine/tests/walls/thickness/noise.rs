use super::{Microns, ToPrimitive, WallSettings, layer, measure, plan, point, tube};

// Offset two independently noisy contours of a fluted tube. The local
// thickness varies with the surface normal even without measurement noise.
#[test]
fn small_scan_errors_do_not_create_short_alternating_runs() {
    for (seed, t) in [
        (12345u64, 800.),
        (777, 1500.),
        (99, 500.),
        (19 * 7919, 2060.),
        (40 * 7919, 350.),
    ] {
        let mut state = seed;
        let mut random = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state % 10000).to_f64().unwrap() / 10000.
        };
        let modes: Vec<_> = (2..8)
            .map(|k| {
                (
                    f64::from(k),
                    random() * 1800.,
                    random() * std::f64::consts::TAU,
                )
            })
            .collect();
        let n = if !(400.0..2000.).contains(&t) {
            200
        } else {
            1200
        };
        let noise: Vec<_> = (0..n).map(|_| 30. * (random() - 0.5)).collect();
        let ring = |inset: f64, offset: usize| {
            (0..n)
                .map(|i| {
                    let a = i.to_f64().unwrap() * std::f64::consts::TAU / n.to_f64().unwrap();
                    let r = 25000. - inset
                        + modes
                            .iter()
                            .map(|&(k, m, p)| m * (k * a + p).sin())
                            .sum::<f64>()
                        + noise[(i + offset) % n];
                    point(
                        (r * a.cos()).to_i32().unwrap(),
                        (r * a.sin()).to_i32().unwrap(),
                    )
                })
                .collect()
        };
        let input = [layer(vec![tube(ring(0., 0), ring(t, n / 3))])];
        let settings = WallSettings::try_new(Microns(400), Microns(420), 2).unwrap();
        let result = plan(&input, settings).unwrap();
        let l = &result.layers[0];
        let b = measure(&input[0].regions[0], l);
        eprintln!(
            "noisy {t} {} paths {} details {} fill: {b:?}",
            l.walls.len(),
            result.details.len(),
            l.interior.len()
        );
        if t == 350. {
            assert_eq!(result.details.len(), 1);
            assert_eq!(
                result.details[0].change,
                slicer_engine::DetailChange::Widened
            );
            assert_eq!(l.walls.len(), 1);
            assert!(b.gap < 0.03);
        } else {
            assert!(result.details.is_empty());
            assert!((0.97..=1.03).contains(&b.material) && b.gap < 0.03 && b.overlap < 0.03);
            assert!(l.walls.len() <= 16);
        }
        if t == 800. {
            assert_eq!(l.walls.len(), 2);
        }
        assert!(
            l.walls
                .iter()
                .flat_map(|w| &w.widths)
                .all(|w| (340..680).contains(&w.0))
        );
    }
}
