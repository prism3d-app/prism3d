use super::{Microns, ToPrimitive, WallSettings, layer, measure, plan, point, tube};

// Offset two independently noisy contours of a fluted tube. The local
// thickness varies with the surface normal even without measurement noise.
fn fluted_tube(seed: u64, t: f64, n: usize) -> slicer_engine::Region {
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
    tube(ring(0., 0), ring(t, n / 3))
}

#[test]
fn dense_scan_noise_does_not_split_a_wall_at_each_medial_spur() {
    let settings = WallSettings::try_new(Microns(400), Microns(420), 2).unwrap();
    for seed in 5000..5005 {
        let input = [layer(vec![fluted_tube(seed, 1200., 4000)])];
        let result = plan(&input, settings).unwrap();
        let paths = result.layers[0].walls.len();
        assert!(paths <= 220, "seed {seed}: {paths} separate paths");
    }
}

#[test]
fn small_scan_errors_do_not_create_short_alternating_runs() {
    for (seed, t) in [
        (12345u64, 800.),
        (777, 1500.),
        (99, 500.),
        (19 * 7919, 2060.),
        (40 * 7919, 350.),
    ] {
        let n = if (400.0..2000.).contains(&t) {
            1200
        } else {
            200
        };
        let input = [layer(vec![fluted_tube(seed, t, n)])];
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
        if t == 1500. {
            assert_eq!(l.walls.len(), 3);
        }
        assert!(
            l.walls
                .iter()
                .flat_map(|w| &w.widths)
                .all(|w| (340..680).contains(&w.0))
        );
    }
}
