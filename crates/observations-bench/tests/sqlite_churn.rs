use std::fs;
use std::process::Command;
use std::sync::OnceLock;

fn bench() -> Command {
    Command::new(env!("CARGO_BIN_EXE_observations-bench"))
}

fn rows(metric: &str) -> Vec<Vec<&'static str>> {
    // Both reports come from the same disposable subprocess and WAL interruption.
    static REPORT: OnceLock<String> = OnceLock::new();
    REPORT
        .get_or_init(|| {
            let result = bench()
                .args(["sqlite-churn", "dryer-outage"])
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
            String::from_utf8(result.stdout).unwrap()
        })
        .lines()
        .filter_map(|line| {
            let (tag, fields) = line.split_once(',')?;
            (tag == metric).then(|| fields.split(',').collect())
        })
        .collect()
}

fn number(value: &str) -> u64 {
    value.parse().unwrap()
}

#[test]
fn rolling_week_replaces_the_dryer_cycle_including_its_late_ticks_and_outage() {
    // 192 hours × 2 delayed channels. The previous cycle has 442 dense
    // minutes/channel (eight hours less the 38-minute outage).
    let writes = rows("sqlite_churn")
        .iter()
        .map(|r| {
            (
                r[0],
                r[1],
                [r[2], r[3], r[4], r[9], r[10], r[12]].map(number),
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(
        writes,
        [
            ("dryer-outage", "samples", [192, 14194, 384, 0, 0, 14578]),
            (
                "dryer-outage",
                "tiered-24h",
                [192, 14194, 384, 3520, 884, 11942]
            ),
        ]
    );
    // Final eight active hours are still hot; both null markers stay raw.
    let disk = rows("sqlite_churn_disk")
        .iter()
        .map(|r| (r[1], [r[9], r[10], r[11], r[12]].map(number)))
        .collect::<Vec<_>>();
    assert_eq!(
        disk,
        [
            ("samples", [13088, 0, 0, 2]),
            ("tiered-24h", [13088, 0, 0, 2])
        ]
    );
}

#[test]
fn both_graph_windows_are_verified_through_each_retention_step() {
    let checked = rows("sqlite_churn_read")
        .iter()
        .map(|r| (r[1], number(r[2]), number(r[3])))
        .collect::<Vec<_>>();
    assert_eq!(
        checked,
        [
            ("samples", 6, 192),
            ("samples", 168, 192),
            ("tiered-24h", 6, 192),
            ("tiered-24h", 168, 192),
        ]
    );
}

#[test]
fn wal_reopen_keeps_thirty_committed_fleet_hours_and_only_six_compacted_hours() {
    let recovered = rows("sqlite_large_wal");
    let [row] = recovered.as_slice() else {
        panic!("expected one fleet interruption");
    };
    // 648,000 generated minus 25 × 192 deferred and 6 × 48 × 359 folded.
    assert_eq!(
        (row[0], number(row[1]), number(row[5]), number(row[6])),
        ("fleet", 30, 539808, 17280)
    );
    assert!(number(row[3]) > 64 * 1024 * 1024);
    assert!(number(row[10]) > number(row[2]));
}

#[test]
fn wal_child_refuses_an_existing_fixture_directory() {
    let dir = tempfile::tempdir().unwrap();
    let fixture = dir.path().join("wal-fixture");
    fs::create_dir(&fixture).unwrap();
    let result = bench()
        .arg("sqlite-wal-child")
        .current_dir(dir.path())
        .output()
        .unwrap();
    assert_eq!(result.status.code(), Some(1));
    assert_eq!(fs::read_dir(fixture).unwrap().count(), 0);
}
