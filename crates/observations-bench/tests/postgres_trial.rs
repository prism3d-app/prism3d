//! Offline payload check and opt-in, destructive-to-its-own-server timing trial.

use std::fs::File;
use std::io::{BufRead, BufReader, Seek, Write};
use std::process::{Command, Output, Stdio};
use std::time::Instant;

fn replay(workload: &str) -> File {
    let mut file = tempfile::tempfile().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_observations-bench"))
        .args(["postgres-churn-sql", workload])
        .stdout(file.try_clone().unwrap())
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    file.rewind().unwrap();
    file
}

#[test]
fn churn_feeds_raw_readings_including_the_gap_and_reconnect_to_either_layout() {
    let rows = BufReader::new(replay("dryer-outage"))
        .lines()
        .map(Result::unwrap)
        .filter_map(|line| {
            let mut fields = line.split('\t');
            let series = fields.next()?.parse::<u32>().ok()?;
            let second = fields.next()?.parse::<u32>().unwrap();
            let value = match fields.next().unwrap() {
                "\\N" => None,
                field => Some(field.parse::<i32>().unwrap()),
            };
            assert_eq!(fields.next(), None);
            Some((series, second, value))
        })
        .collect::<Vec<_>>();
    assert_eq!(rows.len(), 14_578);
    let power = rows
        .into_iter()
        .filter(|&(series, second, _)| series == 0 && (673_305..=675_600).contains(&second))
        .collect::<Vec<_>>();
    assert_eq!(
        power,
        [
            (0, 673_305, Some(868)),
            (0, 673_320, None),
            (0, 675_600, Some(883))
        ]
    );
}

const IMAGE: &str =
    "postgres@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325";
const DATA: &str = "/var/lib/postgresql/data/trial";

fn docker() -> Command {
    let mut cmd = Command::new("docker");
    cmd.env_remove("DOCKER_CONTEXT")
        .args(["--host", "unix:///var/run/docker.sock"]);
    cmd
}

fn checked(output: Output) -> String {
    assert!(output.status.success(), "{output:?}");
    String::from_utf8(output.stdout).unwrap()
}

struct Cluster(String);

impl Drop for Cluster {
    fn drop(&mut self) {
        // Only our daemon-issued container id; --rm owns the anonymous PGDATA.
        let status = docker().args(["kill", &self.0]).output();
        if !status.as_ref().is_ok_and(|out| out.status.success()) {
            eprintln!("failed to remove trial {}: {status:?}", self.0);
        }
    }
}

impl Cluster {
    fn start() -> Self {
        // Bound the lifetime even if the host test is interrupted.
        let id = checked(
            docker()
                .args([
                    "run",
                    "--pull=never",
                    "--rm",
                    "--init",
                    "-d",
                    "--network",
                    "none",
                    "--user",
                    "postgres",
                    "--entrypoint",
                    "sleep",
                    IMAGE,
                    "600",
                ])
                .output()
                .unwrap(),
        );
        let cluster = Self(id.trim().to_owned());
        checked(
            cluster
                .exec("initdb")
                .args(["-D", DATA, "--no-locale", "-A", "trust"])
                .output()
                .unwrap(),
        );
        checked(
            cluster
                .exec("pg_ctl")
                .args([
                    "-D",
                    DATA,
                    "-l",
                    "/tmp/postgres.log",
                    "-w",
                    "start",
                    "-o",
                    "-c listen_addresses= -c unix_socket_directories=/tmp -c autovacuum=off \
                     -c max_parallel_workers_per_gather=0 -c statement_timeout=60000",
                ])
                .output()
                .unwrap(),
        );
        cluster
    }

    fn exec(&self, program: &str) -> Command {
        let mut cmd = docker();
        cmd.args(["exec", "-i", &self.0, "timeout", "300", program]);
        cmd
    }

    fn psql(&self) -> Command {
        let mut cmd = self.exec("psql");
        cmd.args([
            "-X",
            "-qAt",
            "-F",
            ",",
            "-h",
            "/tmp",
            "-d",
            "postgres",
            "-v",
            "ON_ERROR_STOP=1",
        ]);
        cmd
    }

    fn restart(&self, expected: [i64; 6]) -> (f64, f64) {
        // Wait for an actual insert, then interrupt the open transaction.
        let mut pending = self
            .psql()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(
            pending.stdin.as_mut().unwrap(),
            "BEGIN; INSERT INTO trial.samples VALUES (0, -1, 42) RETURNING t;"
        )
        .unwrap();
        let mut reply = BufReader::new(pending.stdout.take().unwrap());
        let mut row = String::new();
        reply.read_line(&mut row).unwrap();
        assert_eq!(row.trim().parse::<i64>().unwrap(), -1);
        let start = Instant::now();
        checked(
            self.exec("pg_ctl")
                .args([
                    "-D",
                    DATA,
                    "-l",
                    "/tmp/postgres.log",
                    "-m",
                    "immediate",
                    "-w",
                    "restart",
                ])
                .output()
                .unwrap(),
        );
        let ready_ms = start.elapsed().as_secs_f64() * 1000.0;
        let recovered = checked(
            self.psql()
                .args(["-c", "SELECT * FROM trial.inventory"])
                .output()
                .unwrap(),
        );
        let elapsed = start.elapsed().as_secs_f64() * 1000.0;
        pending.wait().unwrap();
        assert_eq!(inventory(recovered.trim()), expected);
        (ready_ms, elapsed)
    }
}

fn inventory(row: &str) -> [i64; 6] {
    row.split(',')
        .map(|field| field.parse().unwrap())
        .collect::<Vec<_>>()
        .try_into()
        .unwrap()
}

fn run(workload: &str, layout: &str, retained: [i64; 4]) -> Vec<(u32, u32, u32, String)> {
    let script = replay(workload);
    let cluster = Cluster::start();
    let report = checked(
        cluster
            .psql()
            .args(["-v", &format!("tiered={}", layout == "tiered-24h")])
            .stdin(script)
            .output()
            .unwrap(),
    );
    println!("{report}");
    let before = report
        .lines()
        .find_map(|line| line.strip_prefix("pg_inventory,"))
        .unwrap();
    let expected = inventory(before);
    let [stored, minutes, inputs, valid, oldest, _] = expected;
    assert_eq!([stored, minutes, inputs, valid], retained);
    assert_eq!(oldest, 86_400);
    let (ready, verified) = cluster.restart(expected);
    println!("columns,pg_restart,workload,layout,ready_ms,verified_ms");
    println!("pg_restart,{workload},{layout},{ready:.3},{verified:.3}");
    let mut charts = Vec::new();
    for line in report.lines() {
        let fields = line.split(',').collect::<Vec<_>>();
        if let ["pg_probe", case, plan, end, hours, points, digest, ..] = fields.as_slice() {
            assert_eq!((*case, *plan), (workload, layout));
            charts.push((
                end.parse().unwrap(),
                hours.parse().unwrap(),
                points.parse().unwrap(),
                digest.to_string(),
            ));
        }
    }
    assert_eq!(charts.len(), 48);
    charts
}

#[test]
#[ignore = "opt-in destructive restart and eight-day PostgreSQL timings"]
fn charts_match_under_ingestion_and_pruned_history_survives_restart() {
    // Seven days survive. Only the print's first eight hours and six
    // fleet days are dense and old enough to be summarized.
    for (workload, inputs, valid, stored, minutes) in [
        ("dryer-outage", 13_138, 13_136, 13_138, 0),
        ("idle", 40_320, 40_320, 40_320, 0),
        ("long-print", 497_288, 497_280, 385_928, 3_840),
        ("fleet", 3_628_800, 3_628_800, 1_555_200, 414_720),
    ] {
        let indexed = run(workload, "samples", [inputs, 0, inputs, valid]);
        let tiered = run(workload, "tiered-24h", [stored, minutes, inputs, valid]);
        assert_eq!(indexed, tiered);
    }
}
