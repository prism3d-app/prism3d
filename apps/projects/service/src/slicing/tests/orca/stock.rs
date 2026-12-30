//! The trusted release discovery path, with the same pinned runtime as the owner proof.

use super::*;

const MACHINE: &str = "Snapmaker U1 (0.4 nozzle)";
const PROCESS: &str = "0.20 Standard @Snapmaker U1 (0.4 nozzle)";
const FILAMENT: &str = "Generic PLA @U1 0.4 nozzle";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires the pinned native Orca runtime, stock profiles and offline Linux sandbox"]
async fn release_registers_the_verified_u1_and_honors_orca_opt_out() {
    let opted_out = release(engines::load_orca(
        Path::new("/opt/orca-proof"),
        Some("disabled".as_ref()),
        Some("256".as_ref()),
    ))
    .await;
    assert_eq!(
        wait_for(&opted_out.api, "empty").await["installed"],
        json!([])
    );
    let (status, body) = request(&opted_out.api, send(PROFILES).body(Body::empty()).unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!([]));
    create_project(&opted_out.api).await;

    let running = release(engines::installed()).await;
    let api = &running.api;
    assert_eq!(
        wait_for(api, "installed").await["installed"],
        json!(["orca_slicer"])
    );
    let profile = offered_u1(api).await;
    let id = Uuid::new_v4();
    let source = json!({"device":Uuid::new_v4()});
    let plan = json!({
        "id":id, "source":source, "choice":profile["server"],
        "printer":{"target":profile["target"]}, "settings":profile["settings"]
    });
    let (status, body) = request(api, json_request("/api/slicer/availability", plan.clone())).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["availability"],
        json!({"available":{"version":profile["version"]}})
    );
    check_stock_slice(api, plan, id, &source, &profile["version"]).await;
}

async fn offered_u1(api: &Router) -> Value {
    let (status, body) = request(api, send(PROFILES).body(Body::empty()).unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    let [profile]: [Value; 1] = serde_json::from_slice(&body).unwrap();
    let version = profile["version"].as_str().unwrap();
    let (vendor, digest) = version.split_once('+').unwrap();
    assert_eq!(vendor, "2.5.5");
    assert_eq!(digest.len(), 64);
    assert_eq!(
        profile,
        json!({
            "server":"orca_slicer", "version":version, "preview":"orca_u1_deposition",
            "target":{"maker":"other","model":"Snapmaker U1","nozzle_microns":400},
            "settings":{"slicer":"orca_slicer","profiles":{
                "printer":MACHINE,"process":PROCESS,"filaments":[FILAMENT],"overrides":{}
            }}
        })
    );
    profile
}

async fn check_stock_slice(api: &Router, plan: Value, id: Uuid, source: &Value, version: &Value) {
    let printer = plan["printer"].clone();
    let geometry = box_3mf(3, Prepared3mf::GeometryOnly).unwrap();
    submit_plates(api, plan, Encoding::ThreeMf, &[(FIRST, &geometry)]).await;
    let job = settled_for(api, id, source, &printer).await;
    assert_eq!(version, &json!(job.version));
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

async fn release(engines: impl Future<Output = Engines> + Send + 'static) -> Fixture {
    workspace_with(
        (
            JobMode::Enabled,
            Ok(Selection::Sqlite("slicer.sqlite3".into())),
        ),
        engines,
        None,
        |_| (),
        None,
    )
    .await
}
