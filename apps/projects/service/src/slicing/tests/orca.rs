//! Exercise the real Workspace route, Storage lease and pinned CLI offline.

use super::*;
use prism3d_contracts::slicer_v2::{Encoding, Failure, Maker};
use slicer_service::{
    model::{Job, State},
    orca::{Orca, Preset},
};
use test_support::slicer::box_stl;

const MODEL: &str = "Prism3D offline fixture";
const SECOND_MODEL: &str = "Prism3D alternate fixture";
const MACHINE: &[u8] = br#"{
    "type":"machine", "from":"system", "name":"Offline 0.4", "printer_model":"Prism3D offline fixture",
    "printer_technology":"FFF", "nozzle_diameter":["0.4"], "machine_start_gcode":"", "machine_end_gcode":"",
    "printable_area":["0x0","180x0","180x180","0x180"], "printable_height":"180",
    "use_relative_e_distances":"0"
}"#;
const PROCESS: &[u8] = br#"{
    "type":"process", "from":"system", "name":"Offline 0.20",
    "layer_height":"0.2", "enable_prime_tower":"0", "skirt_loops":"0", "brim_type":"no_brim"
}"#;
const FILAMENT: &[u8] = br#"{
    "type":"filament", "from":"system", "name":"Offline PLA", "filament_type":["PLA"]
}"#;
const SECOND_MACHINE: &[u8] = br#"{
    "type":"machine", "from":"system", "name":"Alternate 0.6", "printer_model":"Prism3D alternate fixture",
    "printer_technology":"FFF", "nozzle_diameter":["0.6"], "machine_start_gcode":"", "machine_end_gcode":"",
    "printable_area":["0x0","180x0","180x180","0x180"], "printable_height":"180",
    "use_relative_e_distances":"0"
}"#;
const SECOND_PROCESS: &[u8] = br#"{
    "type":"process", "from":"system", "name":"Alternate 0.28",
    "layer_height":"0.28", "enable_prime_tower":"0", "skirt_loops":"0", "brim_type":"no_brim"
}"#;
const SECOND_FILAMENT: &[u8] = br#"{
    "type":"filament", "from":"system", "name":"Alternate PLA", "filament_type":["PLA"]
}"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires the pinned native OrcaSlicer runtime and an offline Linux container"]
async fn projects_slices_verified_plates_with_real_orca_without_offering_u1() {
    let f = projects().await;
    let api = &f.api;
    wait_for(api, "installed").await;
    let source = json!({"device":Uuid::new_v4()});
    let mut u1 = plan(Uuid::new_v4(), source.clone());
    u1["printer"]["target"]["model"] = json!("Snapmaker U1");
    let (_, body) = request(api, json_request("/api/slicer/availability", u1)).await;
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["availability"],
        json!({"unavailable":"unsupported_printer"})
    );
    check_cancellation(api).await;
    check_prepared_3mf(api).await;

    let job = Uuid::new_v4();
    submit_plates(
        api,
        plan(job, source.clone()),
        Encoding::Stl,
        &[(FIRST, b"invalid"), (SECOND, &box_stl(3))],
    )
    .await;
    let final_job = settled(api, job, &source).await;
    assert!(final_job.version.starts_with("2.5.5+"));
    assert_eq!(
        final_job.plates[0].state,
        State::Failed(Failure::InvalidInput)
    );
    let State::Sliced(result) = &final_job.plates[1].state else {
        panic!(
            "expected the valid sibling to slice: {:?}",
            final_job.plates[1].state
        );
    };
    let (status, bytes) = download(api, job, SECOND).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(result.size, u64::try_from(bytes.len()).unwrap());
    assert_eq!(result.checksum.0, <[u8; 32]>::from(Sha256::digest(&bytes)));
    assert_eq!(result.summary.format, Format::Gcode);
    check_toolpath(&String::from_utf8(bytes).unwrap());
}

async fn projects() -> Fixture {
    let engine = Orca::probe(
        "/usr/local/bin/slicer-launch".into(),
        "/opt/orca-proof".into(),
        "/run/slicer".into(),
        256,
        vec![
            Preset {
                target: Target {
                    maker: Maker::Other,
                    model: MODEL.into(),
                    nozzle_microns: 400.try_into().unwrap(),
                },
                machine: MACHINE,
                process: PROCESS,
                filament: FILAMENT,
            },
            Preset {
                target: Target {
                    maker: Maker::Other,
                    model: SECOND_MODEL.into(),
                    nozzle_microns: 600.try_into().unwrap(),
                },
                machine: SECOND_MACHINE,
                process: SECOND_PROCESS,
                filament: SECOND_FILAMENT,
            },
        ],
    )
    .await
    .unwrap();
    let mut engines = Engines::new();
    engines.insert(Server::OrcaSlicer, Arc::new(engine));
    fixture(Selection::Sqlite("slicer.sqlite3".into()), engines).await
}

fn plan(job: Uuid, source: Value) -> Value {
    json!({
        "id":job, "source":source, "choice":"orca_slicer",
        "printer":{"target":{"maker":"other","model":MODEL,"nozzle_microns":400}},
        "settings":{"slicer":"orca_slicer","profiles":{
            "printer":"Offline 0.4","process":"Offline 0.20","filaments":["Offline PLA"],"overrides":{}
        }}
    })
}

async fn submit_plates(
    api: &Router,
    plan: Value,
    encoding: Encoding,
    parts: &[(Uuid, &[u8])],
) -> Job {
    let plates: Vec<_> = parts
        .iter()
        .map(|(id, bytes)| {
            json!({"id":id,"encoding":encoding,"input_bytes":bytes.len(),
                "checksum":<[u8;32]>::from(Sha256::digest(bytes))})
        })
        .collect();
    let description = json!({"request":plan,"plates":plates}).to_string();
    let names: Vec<_> = parts.iter().map(|(id, _)| id.to_string()).collect();
    let mut fields = vec![("plan", description.as_bytes(), None)];
    fields.extend(
        parts
            .iter()
            .zip(&names)
            .map(|((_, bytes), name)| (name.as_str(), *bytes, None)),
    );
    let (status, bytes) = request(api, form("/api/slicer/jobs", &fields)).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&bytes)
    );
    serde_json::from_slice(&bytes).unwrap()
}

async fn settled(api: &Router, job: Uuid, source: &Value) -> Job {
    tokio::time::timeout(Duration::from_secs(10), async {
        let lookup = json!({
            "source":source, "printer":plan(job, source.clone())["printer"],
            "server":"orca_slicer", "plates":[]
        });
        loop {
            let (status, bytes) =
                request(api, json_request("/api/slicer/jobs/file", lookup.clone())).await;
            assert_eq!(status, StatusCode::OK);
            let jobs: Vec<Job> = serde_json::from_slice(&bytes).unwrap();
            if let Some(job) = jobs.into_iter().find(|found| found.request.id.0 == job)
                && job
                    .plates
                    .iter()
                    .all(|plate| !matches!(plate.state, State::Waiting | State::Running(_)))
            {
                return job;
            }
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap()
}

async fn download(api: &Router, job: Uuid, plate: Uuid) -> (StatusCode, Vec<u8>) {
    let path = format!("/api/slicer/jobs/{job}/{plate}/download");
    request(api, send(&path).body(Body::empty()).unwrap()).await
}

async fn check_cancellation(api: &Router) {
    let job = Uuid::new_v4();
    let source = json!({"device":Uuid::new_v4()});
    let accepted = submit_plates(
        api,
        plan(job, source.clone()),
        Encoding::ThreeMf,
        &[(FIRST, &prepared_3mf(160, false))],
    )
    .await;
    // Observe the real executable, not the queued state or the launcher.
    let child = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Some(child) = orca_process().await {
                return child;
            }
            sleep(Duration::from_millis(2)).await;
        }
    })
    .await
    .expect("wait for the official binary to execute");
    let cancel = json_request(
        &format!("/api/slicer/jobs/{job}"),
        json!({"attempt":accepted.attempt,"change":"cancel"}),
    );
    assert_eq!(request(api, cancel).await.0, StatusCode::OK);
    assert_eq!(
        settled(api, job, &source).await.plates[0].state,
        State::Cancelled
    );
    tokio::time::timeout(Duration::from_secs(10), async {
        while tokio::fs::try_exists(&child).await.unwrap() {
            sleep(Duration::from_millis(2)).await;
        }
    })
    .await
    .expect("the cancelled executable must be reaped");
    assert_eq!(download(api, job, FIRST).await.0, StatusCode::NOT_FOUND);
}

async fn check_prepared_3mf(api: &Router) {
    let job = Uuid::new_v4();
    let source = json!({"device":Uuid::new_v4()});
    let mut selected = plan(job, source.clone());
    selected["printer"]["target"]["model"] = json!(SECOND_MODEL);
    selected["printer"]["target"]["nozzle_microns"] = json!(600);
    let (_, body) = request(
        api,
        json_request("/api/slicer/availability", selected.clone()),
    )
    .await;
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["availability"],
        json!({"unavailable":"unsupported_settings"})
    );
    selected["settings"]["profiles"] = json!({
        "printer":"Alternate 0.6", "process":"Alternate 0.28",
        "filaments":["Alternate PLA"], "overrides":{}
    });
    submit_plates(
        api,
        selected,
        Encoding::ThreeMf,
        &[
            (FIRST, &prepared_3mf(3, true)),
            (SECOND, &prepared_3mf(3, false)),
        ],
    )
    .await;
    let completed = settled(api, job, &source).await;
    assert_eq!(
        completed.plates[0].state,
        State::Failed(Failure::InvalidInput)
    );
    assert_eq!(download(api, job, FIRST).await.0, StatusCode::NOT_FOUND);
    let State::Sliced(result) = &completed.plates[1].state else {
        panic!(
            "prepared 3MF did not slice: {:?}",
            completed.plates[1].state
        );
    };
    let (status, bytes) = download(api, job, SECOND).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(result.checksum.0, <[u8; 32]>::from(Sha256::digest(&bytes)));
    let gcode = String::from_utf8(bytes).unwrap();
    assert!(gcode.contains("; printer_settings_id = Alternate 0.6"));
    assert!(gcode.contains("; print_settings_id = Alternate 0.28"));
    assert!(!gcode.contains("G28"));
    check_placement(&gcode);
}

async fn orca_process() -> Option<PathBuf> {
    let mut entries = tokio::fs::read_dir("/proc").await.unwrap();
    while let Some(entry) = entries.next_entry().await.unwrap() {
        let path = entry.path();
        if tokio::fs::read_link(path.join("exe"))
            .await
            .is_ok_and(|exe| exe == Path::new("/opt/orca-proof/bin/orca-slicer"))
        {
            return Some(path);
        }
    }
    None
}

fn check_toolpath(gcode: &str) {
    assert!(gcode.contains("OrcaSlicer 2.5.5"));
    assert!(!gcode.lines().any(|line| line.starts_with("G28")));
    assert!(
        gcode
            .lines()
            .any(|line| line == "; printer_settings_id = Offline 0.4")
    );
    assert!(
        gcode
            .lines()
            .any(|line| line == "; print_settings_id = Offline 0.20")
    );
    check_placement(gcode);
}

fn check_placement(gcode: &str) {
    let extrusions = gcode
        .lines()
        .filter(|line| line.starts_with("G1 X") && line.contains(" E"));
    let mut observed = false;
    for line in extrusions {
        let mut fields = line.split_ascii_whitespace().skip(1);
        let x: f64 = fields
            .next()
            .unwrap()
            .strip_prefix('X')
            .unwrap()
            .parse()
            .unwrap();
        let y: f64 = fields
            .next()
            .unwrap()
            .strip_prefix('Y')
            .unwrap()
            .parse()
            .unwrap();
        assert!(
            (32.5..=43.5).contains(&x) && (26.5..=35.5).contains(&y),
            "{x}, {y}"
        );
        observed = true;
    }
    assert!(observed);
}

fn prepared_3mf(height: u8, vendor_settings: bool) -> Vec<u8> {
    use std::{fmt::Write as _, io::Write as _};
    use zip::{ZipWriter, write::SimpleFileOptions};

    let mut model = String::from(
        r#"<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" unit="millimeter"><resources><object id="1" type="model"><mesh><vertices>"#,
    );
    for z in [0, height] {
        for (x, y) in [(0, 0), (10, 0), (10, 8), (0, 8)] {
            write!(model, r#"<vertex x="{x}" y="{y}" z="{z}"/>"#).unwrap();
        }
    }
    model.push_str("</vertices><triangles>");
    for [a, b, c, d] in [
        [0, 3, 2, 1],
        [4, 5, 6, 7],
        [0, 1, 5, 4],
        [1, 2, 6, 5],
        [2, 3, 7, 6],
        [3, 0, 4, 7],
    ] {
        write!(
            model,
            r#"<triangle v1="{a}" v2="{b}" v3="{c}"/><triangle v1="{a}" v2="{c}" v3="{d}"/>"#
        )
        .unwrap();
    }
    model.push_str(
        r#"</triangles></mesh></object></resources><build><item objectid="1" transform="1 0 0 0 1 0 0 0 1 33 27 0"/></build></model>"#,
    );
    let mut zip = ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for (name, bytes) in [
        ("[Content_Types].xml", br#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>"#.as_slice()),
        ("_rels/.rels", br#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="start" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/3dmodel.model"/></Relationships>"#.as_slice()),
        ("3D/3dmodel.model", model.as_bytes()),
    ] {
        zip.start_file(name, SimpleFileOptions::default()).unwrap();
        zip.write_all(bytes).unwrap();
    }
    if vendor_settings {
        zip.start_file(
            "Metadata/project_settings.config",
            SimpleFileOptions::default(),
        )
        .unwrap();
        zip.write_all(
            br#"{"printer_model":"Not selected","machine_start_gcode":"; fixture-note"}"#,
        )
        .unwrap();
    }
    zip.finish().unwrap().into_inner()
}
