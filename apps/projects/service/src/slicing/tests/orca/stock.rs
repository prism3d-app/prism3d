//! The trusted release discovery path, with the same pinned runtime as the owner proof.

use super::*;

const RUNTIME: &str = "/opt/orca-proof";
const MACHINE: &str = "Snapmaker U1 (0.4 nozzle)";
const PROCESS: &str = "0.20 Standard @Snapmaker U1 (0.4 nozzle)";
const FILAMENT: &str = "Generic PLA @U1 0.4 nozzle";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires the pinned native Orca runtime, stock profiles and offline Linux sandbox"]
async fn release_registers_the_verified_u1_and_honors_orca_opt_out() {
    let opted_out = release(Some("disabled")).await;
    assert_eq!(
        wait_for(&opted_out.api, "empty").await["installed"],
        json!([])
    );
    create_project(&opted_out.api).await;

    let running = release(None).await;
    let api = &running.api;
    assert_eq!(
        wait_for(api, "installed").await["installed"],
        json!(["orca_slicer"])
    );
    let id = Uuid::new_v4();
    let source = json!({"device":Uuid::new_v4()});
    let plan = json!({
        "id":id, "source":source, "choice":"orca_slicer",
        "printer":{"target":{"maker":"other","model":"Snapmaker U1","nozzle_microns":400}},
        "settings":{"slicer":"orca_slicer","profiles":{
            "printer":MACHINE,"process":PROCESS,"filaments":[FILAMENT],"overrides":{}
        }}
    });
    let (status, body) = request(api, json_request("/api/slicer/availability", plan.clone())).await;
    assert_eq!(status, StatusCode::OK);
    let availability = serde_json::from_slice::<Value>(&body).unwrap();
    let Availability::Available { version } =
        serde_json::from_value(availability["availability"].clone()).unwrap()
    else {
        panic!("expected the stock U1 to be available: {availability}");
    };
    let (vendor, digest) = version.split_once('+').unwrap();
    assert_eq!(vendor, "2.5.5");
    assert_eq!(digest.len(), 64);

    let printer = plan["printer"].clone();
    let geometry = box_3mf(3, Prepared3mf::GeometryOnly).unwrap();
    submit_plates(api, plan, Encoding::ThreeMf, &[(FIRST, &geometry)]).await;
    let job = settled_for(api, id, &source, &printer).await;
    assert_eq!(job.version, version);
    let State::Sliced(result) = &job.plates[0].state else {
        panic!("stock U1 did not slice: {:?}", job.plates[0].state);
    };
    let (status, bytes) = download(api, id, FIRST).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(result.summary.format, Format::Gcode);
    assert_eq!(result.checksum.0, <[u8; 32]>::from(Sha256::digest(&bytes)));
    let gcode = String::from_utf8(bytes).unwrap();
    let path = Toolpath(&gcode);
    assert_eq!(path.setting("printer_settings_id"), Some(MACHINE));
    assert_eq!(path.setting("print_settings_id"), Some(PROCESS));
    assert_eq!(path.count("PRINT_START"), 1);
    assert!(path.count("M83") > 0);
}

async fn release(setting: Option<&'static str>) -> Fixture {
    let load = engines::load_orca(
        Path::new(RUNTIME),
        setting.map(AsRef::as_ref),
        Some("256".as_ref()),
    );
    workspace_with(
        Selection::Sqlite("slicer.sqlite3".into()),
        load,
        None,
        |_| (),
        None,
    )
    .await
}
