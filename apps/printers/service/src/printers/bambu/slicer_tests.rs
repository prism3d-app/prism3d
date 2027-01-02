use serde_json::json;

use super::*;
use crate::printers::bambu::positions::positions;

const TWO_PLATES: &str = r##"<?xml version="1.0" encoding="UTF-8"?>
<config>
  <header><header_item key="X-BBL-Client-Type" value="slicer"/></header>
  <plate>
    <metadata key="index" value="1"/>
    <filament id="1" tray_info_idx="GFA00" type="PLA" color="#FFFFFF" used_m="1.00" used_g="3.00"/>
  </plate>
  <plate>
    <metadata key="index" value="2"/>
    <filament id="1" tray_info_idx="GFA00" type="PLA" color="#FFFFFF" used_m="30.1" used_g="90.25"/>
    <filament id="3" tray_info_idx="GFL99" type="PETG" color="#00AE42" used_m="9.0" used_g="27.5"/>
    <filament id="4" type="PLA" color="#000000" used_m="0" used_g="0"/>
  </plate>
</config>"##;

fn amounts(xml: &str, plate: u32) -> Option<Vec<(u32, f64)>> {
    planned(xml, plate).map(|plan| {
        plan.filaments
            .into_iter()
            .map(|f| (f.id, f.grams))
            .collect()
    })
}

#[test]
fn the_plate_being_printed_gives_the_grams_of_each_filament_it_uses() {
    assert_eq!(
        amounts(TWO_PLATES, 2),
        Some(vec![(1, 90.25), (3, 27.5)]),
        "a filament the plate does not use is left out"
    );
    assert_eq!(amounts(TWO_PLATES, 1), Some(vec![(1, 3.0)]));
    assert_eq!(amounts(TWO_PLATES, 5), None, "no plate is guessed");
    let one = r#"<config><plate><metadata key="index" value="4"/><filament id="2" used_g="12.5"/></plate></config>"#;
    assert_eq!(
        amounts(one, 1),
        Some(vec![(2, 12.5)]),
        "a 3MF of one plate is that plate"
    );
    assert_eq!(amounts("not xml", 1), None);
}

fn h2d() -> Value {
    json!({
        "ams": {"ams": [
            {"id": "0", "tray": [{"id": "0", "tray_type": "PLA"}, {"id": "1"}, {"id": "2", "tray_type": "PETG"}, {"id": "3"}]},
            {"id": "128", "tray": [{"id": "0", "tray_type": "ABS"}]}
        ]},
        "vir_slot": [{"id": "255", "tray_type": "TPU"}, {"id": "254", "tray_type": ""}]
    })
}

fn fed(print: &Value, planned: &[(u32, f64)]) -> Vec<(String, i32, f64)> {
    let planned: Vec<_> = planned
        .iter()
        .map(|&(id, grams)| FilamentAmount {
            id,
            grams,
            millimeters: None,
        })
        .collect();
    feeds(print, &positions(print), &planned)
        .0
        .into_iter()
        .map(|f| (f.feed.holder, f.feed.position, f.feed.grams))
        .collect()
}

#[test]
fn the_mapping_names_the_ams_position_or_holder_that_feeds_each_filament() {
    let mut print = h2d();
    // Filament 1 from AMS 0 tray 2, 2 unused, 3 from the AMS HT, 4 from the right holder.
    print["mapping"] = json!([2, 65535, 32768, 65280]);
    assert_eq!(
        fed(&print, &[(1, 90.0), (3, 27.5), (4, 5.0)]),
        [
            ("ams:0".to_string(), 3, 90.0),
            ("ams:128".to_string(), 1, 27.5),
            ("external:255".to_string(), 1, 5.0),
        ]
    );
    assert!(
        fed(&print, &[(2, 10.0)]).is_empty(),
        "an unused filament feeds nothing"
    );
    // Two filaments from one spot add up.
    print["mapping"] = json!([0, 0]);
    assert_eq!(
        fed(&print, &[(1, 1.5), (2, 2.0)]),
        [("ams:0".to_string(), 1, 3.5)]
    );
}

#[test]
fn a_spot_the_report_does_not_list_or_no_mapping_feeds_nothing() {
    let mut print = h2d();
    print["mapping"] = json!([0x0207, 0xF700]);
    assert!(
        fed(&print, &[(1, 10.0), (2, 4.0), (3, 1.0)]).is_empty(),
        "AMS 2, a bypass feed and a filament past the mapping name no spot here"
    );
    print.as_object_mut().unwrap().remove("mapping");
    assert!(fed(&print, &[(1, 10.0)]).is_empty(), "nothing is guessed");
}

#[test]
fn a_printer_with_only_its_external_spool_feeds_from_it() {
    let print = json!({"vt_tray": {"id": "254", "tray_type": "PLA"}});
    assert_eq!(fed(&print, &[(1, 8.0)]), [("external".to_string(), 1, 8.0)]);
    assert!(
        fed(&print, &[(1, 8.0), (2, 1.0)]).is_empty(),
        "two filaments cannot both come from it"
    );
    let mut mapped = print.clone();
    mapped["mapping"] = json!([0xFE00]);
    assert_eq!(
        fed(&mapped, &[(1, 8.0)]),
        [("external".to_string(), 1, 8.0)]
    );
}

#[test]
fn feeds_are_attached_only_for_the_planned_job_and_plate() {
    let mut print = h2d();
    print["mapping"] = json!([0]);
    print["subtask_name"] = json!("Bracket");
    print["gcode_state"] = json!("RUNNING");
    print["subtask_id"] = json!("2201");
    let report = json!({ "print": print.clone() });
    let planned = Planned {
        job: "Bracket".to_string(),
        job_id: Some("2201".to_string()),
        plate: 2,
        amounts: Amounts {
            filaments: vec![FilamentAmount {
                id: 1,
                grams: 12.0,
                millimeters: None,
            }],
            complete: true,
        },
    };
    let feeds = |plate: u32, planned: &Planned| {
        let mut status = crate::printers::bambu::report::parse(&report);
        attach(&mut status, &print, plate, planned, None);
        status.readings.unwrap().feeds.len()
    };
    assert_eq!(feeds(2, &planned), 1);
    assert_eq!(feeds(1, &planned), 0, "another plate of the same project");
    let other = Planned {
        job: "Benchy".to_string(),
        ..planned.clone()
    };
    assert_eq!(feeds(2, &other), 0, "another job");
    let reprint = Planned {
        job_id: Some("2200".to_string()),
        ..planned.clone()
    };
    assert_eq!(
        feeds(2, &reprint),
        0,
        "a reprint of the same file and plate is another job"
    );
}

#[test]
fn grams_no_real_print_uses_are_refused_alone_or_added_up() {
    let huge = r#"<config><plate><filament id="1" used_g="1000000000"/><filament id="2" used_g="60000"/></plate></config>"#;
    assert_eq!(
        amounts(huge, 1),
        Some(vec![(2, 60000.0)]),
        "a billion grams is no print"
    );
    let mut print = h2d();
    print["mapping"] = json!([0, 0, 2]);
    assert_eq!(
        fed(&print, &[(1, 60000.0), (2, 60000.0), (3, 5.0)]),
        [("ams:0".to_string(), 3, 5.0)],
        "two filaments from one spot adding up past what a spot can feed"
    );
}

fn nozzle_plan(print: &Value, model: &str, serial: &str, grams: Amounts) -> Option<NozzlePlan> {
    let report = json!({"print": print});
    let mut status = crate::printers::bambu::report::parse(&report);
    let planned = Planned {
        job: status.job_name.clone().unwrap(),
        job_id: status.job_id.clone(),
        plate: 1,
        amounts: grams,
    };
    let model = crate::printers::models::find(model).unwrap();
    let layout = crate::printers::bambu::nozzle_routes::layout(model, Some(serial), print);
    attach(&mut status, print, 1, &planned, layout);
    status.readings.unwrap().nozzle_plan
}

#[test]
fn dual_external_routes_follow_wire_ids_not_order_or_the_active_extruder() {
    use crate::printers::status::{NozzleFeed, NozzlePath};

    let mut print = json!({
        "subtask_name":"two tools",
        "subtask_id":"321",
        "device":{"extruder":{"state":0x10,"info":[{"id":1},{"id":0}]}},
        "vir_slot":[{"id":"254","tray_type":"PLA"},{"id":"255","tray_type":"PETG"}],
        "mapping":[0xFF00,0xFE00]
    });
    let grams = planned(TWO_PLATES, 2).unwrap();
    // Its second used filament has id 3, so index 1 must stay unused.
    print["mapping"] = json!([0xFF00, 0xFFFF, 0xFE00]);
    assert_eq!(
        nozzle_plan(&print, "bambu-h2d", "094-TEST", grams.clone()),
        Some(NozzlePlan::Routed(vec![
            NozzleFeed {
                path: NozzlePath::BambuLeft,
                holder: "external:254".into(),
                position: 1,
                milligrams: 27_500,
                millimeters: Some(9000),
            },
            NozzleFeed {
                path: NozzlePath::BambuRight,
                holder: "external:255".into(),
                position: 1,
                milligrams: 90_250,
                millimeters: Some(30_100),
            },
        ]))
    );
    assert_eq!(
        nozzle_plan(&print, "bambu-h2d", "093-TEST", grams.clone()),
        Some(NozzlePlan::Unresolved),
        "a saved model label is not a matching device identity",
    );
    print["device"]["extruder"]["info"] = json!([{"id": 0}, {"id": 0}]);
    assert_eq!(
        nozzle_plan(&print, "bambu-h2d", "094-TEST", grams.clone()),
        Some(NozzlePlan::Unresolved),
        "a dual feed must not be routed from two reports for the same extruder",
    );
    print["device"]["extruder"]["info"] = json!([{"id": 0}, {"id": 1}]);
    print["mapping"] = json!([0xFF00, 0xFFFF, 0]);
    print["ams"] = json!({"ams":[{"id":"0", "tray":[{"id":"0","tray_type":"PLA"}]}]});
    assert_eq!(
        nozzle_plan(&print, "bambu-h2d", "094-TEST", grams.clone()),
        Some(NozzlePlan::PartiallyRouted(vec![NozzleFeed {
            path: NozzlePath::BambuRight,
            holder: "external:255".into(),
            position: 1,
            milligrams: 90_250,
            millimeters: Some(30_100),
        }])),
        "the unresolved AMS holder does not erase the known external feed",
    );
    print["subtask_id"] = json!("0");
    assert_eq!(nozzle_plan(&print, "bambu-h2d", "094-TEST", grams), None);
}

#[test]
fn a_fixed_nozzle_routes_only_a_complete_unambiguous_plan() {
    use crate::printers::status::{NozzleFeed, NozzlePath};

    let mut print = json!({
        "subtask_name":"one tool","subtask_id":"601",
        "ams":{"ams":[{"id":"0","tray":[{"id":"0","tray_type":"PLA"}]}]},
        "mapping":[0]
    });
    let grams = planned(TWO_PLATES, 1).unwrap();
    assert_eq!(
        nozzle_plan(&print, "bambu-p2s", "22E-TEST", grams.clone()),
        Some(NozzlePlan::Routed(vec![NozzleFeed {
            path: NozzlePath::Only,
            holder: "ams:0".into(),
            position: 1,
            milligrams: 3000,
            millimeters: Some(1000),
        }]))
    );
    print["device"] = json!({"extruder":{"info":[{"id":0}]}});
    assert!(matches!(
        nozzle_plan(&print, "bambu-h2s", "093-TEST", grams.clone()),
        Some(NozzlePlan::Routed(_))
    ));
    print["device"] = json!({"extruder":{"info":[{"id":1}]}});
    assert_eq!(
        nozzle_plan(&print, "bambu-h2s", "093-TEST", grams.clone()),
        Some(NozzlePlan::Unresolved),
        "a report contradicting the fixed layout must not establish a route",
    );
    print.as_object_mut().unwrap().remove("device");
    let partial = planned(
        r#"<config><plate><filament id="1" used_g="3"/><filament id="2" used_g="?"/></plate></config>"#,
        1,
    )
    .unwrap();
    assert_eq!(
        nozzle_plan(&print, "bambu-p2s", "22E-TEST", partial),
        Some(NozzlePlan::Unresolved)
    );
    print["ams"]["ams"][0]["tray"] =
        json!([{"id":"0","tray_type":"PLA"},{"id":"0","tray_type":"PETG"}]);
    assert_eq!(
        nozzle_plan(&print, "bambu-p2s", "22E-TEST", grams),
        Some(NozzlePlan::Unresolved),
        "duplicated physical feed position",
    );
}

#[test]
fn lengths_for_the_same_feed_add_without_deriving_missing_meters_from_grams() {
    let print = json!({"mapping":[0,0], "ams":{"ams":[{"id":"0","tray":[{"id":"0"}]}]}});
    for (second, expected) in [
        ("used_m=\"1.03\"", Some(1260)),
        ("", None),
        ("used_m=\"-2\"", None),
    ] {
        let xml = format!(
            r#"<config><plate><filament id="1" used_g="1" used_m="0.23"/><filament id="2" used_g="4" {second}/></plate></config>"#,
        );
        let plan = planned(&xml, 1).unwrap();
        let (feeds, complete) = feeds(&print, &positions(&print), &plan.filaments);
        assert!(complete && plan.complete);
        let [feed] = feeds.as_slice() else {
            panic!("one physical feed")
        };
        assert_eq!(feed.millimeters, expected);
        assert_eq!(feed.feed.grams, 5.0);
    }
}
