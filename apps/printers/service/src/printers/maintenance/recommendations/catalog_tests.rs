use std::collections::HashSet;

use url::Url;

use super::*;
use crate::printers::models::{MODELS, OTHER, find};

#[test]
fn covered_models_are_exact_supported_ids_with_recommendations() {
    let mut covered = HashSet::new();
    for &id in models() {
        assert!(covered.insert(id), "duplicate catalog model: {id}");
        assert_eq!(find(id).map(|model| model.id), Some(id));
        assert!(!for_model(id).is_empty(), "empty catalog model: {id}");
    }

    for model in MODELS.iter() {
        assert_eq!(
            covered.contains(model.id),
            !for_model(model.id).is_empty(),
            "catalog index disagrees with lookup for {}",
            model.id
        );
    }
}

#[test]
fn unknown_and_unverified_variants_do_not_inherit_a_schedule() {
    for id in [
        OTHER,
        "bambu-h2d-pro",
        "bambu-h2",
        "prusa-core-one-plus",
        "prusa-mini",
        "snapmaker-u1-plus",
        "PRUSA-CORE-ONE",
        "",
    ] {
        assert_eq!(for_model(id), &[], "{id}");
    }
}

#[test]
fn recommendations_have_unique_task_keys_valid_bounds_and_manufacturer_sources() {
    for &model in models() {
        let brand = find(model).and_then(|supported| supported.brand);
        let mut keys = HashSet::new();
        for row in for_model(model) {
            assert!(!row.key.is_empty());
            assert!(keys.insert(row.key), "duplicate task: {model}/{}", row.key);
            assert!(!row.work.is_empty(), "{model}/{}", row.key);
            assert_ne!(row.part, Some(""), "{model}/{}", row.key);
            assert!(row.interval.min > 0, "{model}/{}", row.key);
            assert!(row.interval.max >= row.interval.min, "{model}/{}", row.key);
            assert_eq!(Some(row.maker), brand, "{model}/{}", row.key);

            let source = Url::parse(row.url).expect("absolute manufacturer URL");
            assert_eq!(source.scheme(), "https");
            let trusted_domains: &[&str] = match brand {
                Some("Prusa") => &["help.prusa3d.com"],
                Some("Snapmaker") => &["wiki.snapmaker.com"],
                Some("Bambu Lab") => &["wiki.bambulab.com", "us.store.bambulab.com"],
                _ => panic!("no manufacturer source defined for {model}"),
            };
            assert!(trusted_domains.contains(&source.domain().expect("manufacturer domain")));
        }
    }
}

#[test]
fn core_one_uses_distinct_calendar_and_print_hour_guidance() {
    assert_eq!(
        task("prusa-core-one", "lubricate-x-rail").interval,
        Published {
            min: 3,
            max: 6,
            unit: Months,
        }
    );
    assert_eq!(
        task("prusa-core-one", "inspect-x-rail").interval,
        Published {
            min: 200,
            max: 200,
            unit: Hours,
        }
    );
    assert_eq!(
        task("prusa-core-one", "inspect-electrical-connectors").interval,
        Published {
            min: 600,
            max: 800,
            unit: Hours,
        }
    );
    assert_eq!(
        task("prusa-core-one-l", "lubricate-x-rail").url,
        "https://help.prusa3d.com/article/regular-printer-maintenance-core-one-l_970074"
    );
}

#[test]
fn u1_uses_snapmakers_calendar_range_without_a_print_hour_default() {
    assert_eq!(
        task("snapmaker-u1", "clean-pogo-pins").interval,
        Published {
            min: 4,
            max: 6,
            unit: Months,
        }
    );
    let rows = for_model("snapmaker-u1");
    let bounds: HashSet<_> = rows
        .iter()
        .map(|row| (row.interval.min, row.interval.max))
        .collect();
    assert_eq!(bounds, HashSet::from([(1, 1), (3, 3), (4, 6)]));
    assert!(rows.iter().all(|row| row.interval.unit == Months));
}

#[test]
fn bambu_h2_models_keep_their_own_axis_cadence() {
    for (model, expected_months) in [("bambu-h2d", 1), ("bambu-h2s", 3), ("bambu-h2c", 3)] {
        assert_eq!(
            task(model, "service-y-rods").interval,
            Published {
                min: expected_months,
                max: expected_months,
                unit: Months,
            },
            "{model}"
        );
    }
}

#[test]
fn p2s_uses_the_fixed_camera_interval_but_not_usage_tiers_for_the_axes() {
    assert_eq!(
        task("bambu-p2s", "clean-chamber-camera").interval,
        Published {
            min: 6,
            max: 6,
            unit: Months,
        }
    );
    let keys: HashSet<_> = for_model("bambu-p2s").iter().map(|row| row.key).collect();
    assert_eq!(
        keys,
        HashSet::from(["clean-chamber-camera", "replace-chamber-filter"])
    );
}

#[test]
fn the_p1s_filter_does_not_carry_over_to_the_open_frame_p1p() {
    assert_eq!(
        task("bambu-p1s", "replace-chamber-filter").interval,
        Published {
            min: 1440,
            max: 1440,
            unit: Hours,
        }
    );
    assert!(
        for_model("bambu-p1p")
            .iter()
            .all(|row| row.key != "replace-chamber-filter")
    );
}

#[test]
fn h3c_filter_life_is_cumulative_print_time_not_calendar_days() {
    assert_eq!(
        task("bambu-h3c", "replace-chamber-filter").interval,
        Published {
            min: 1440,
            max: 1440,
            unit: Hours,
        }
    );
}

fn task(model: &str, key: &str) -> &'static Recommendation {
    for_model(model)
        .iter()
        .find(|row| row.key == key)
        .unwrap_or_else(|| panic!("missing task: {model}/{key}"))
}
