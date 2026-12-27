//! Opt-in #1059 recorder trial. From the repository root with local Docker:
//! cargo test --locked --release -p prism3d-observations --test capture workload:: -- --ignored --nocapture --test-threads=1
//!
//! Replay #612's synthetic printer polls, not its hourly bulk inserts. Each
//! policy gets a fresh owner database. Compare full graph capture with 30 s
//! spacing (idle at 60 s is a control). Times exclude generation, setup,
//! reads, retirement and size probes. Bytes are SQLite logical pages or
//! PostgreSQL user tables including indexes, not WAL, peak disk or bytes
//! returned to the filesystem.

use std::{ops::Range, time::Instant};

use super::*;
use prism3d_contracts::{
    observations::measurements_v1::{
        CoverageGap, GapReason, HistoryPoint, HistoryReader, ReadPurpose, ResourceOwner, TimeRange,
        bind_reader,
    },
    snapshots_v1::History,
};
use prism3d_observations::{
    GraphBinding, GraphExpiry, Observations, PrinterRelease,
    capture::{Receipt, Recorder},
};
use sqlx::{ConnectOptions, sqlite::SqliteConnectOptions};

// The benchmark is a binary. Share its actual deterministic generator without
// making the owner depend on the archive or benchmark harness.
#[path = "../../../../crates/observations-bench/src/workload.rs"]
mod generated;
use generated::{HOUR, Workload};

const POLICIES: [Sampling; 2] = [
    Sampling::Full,
    Sampling::IntervalSeconds(NonZeroU32::new(30).unwrap()),
];

struct Channel {
    scope: BindingScope,
    phase: Phase,
    inputs: Vec<Observation>,
}

fn channels(workload: Workload, window: Range<i64>) -> Vec<Channel> {
    let width = workload.first_device_series();
    let samples = workload.samples(window.clone());
    let mut channels = Vec::new();
    for source in workload.series() {
        // #612 orders nozzle, target, bed, target, chamber, two fans,
        // progress. Fold targets into their heaters and omit progress.
        let offset = usize::try_from(source.id % width).unwrap();
        // Exercise all 24 fleet devices, but only nozzle and part fan
        // to bound the number of per-binding maintenance transactions.
        if matches!(workload, Workload::Fleet) && !matches!(offset, 0 | 5) {
            continue;
        }
        let (capability, scale, target) = match offset {
            0 | 2 => (Capability::Temperature, 100.0, Some(offset + 1)),
            4 => (Capability::Temperature, 100.0, None),
            5 | 6 => (Capability::FanSpeed, 1.0, None),
            _ => continue,
        };
        let normalized = |value| Finite::new(f64::from(value) / scale).unwrap();
        let device = u128::from(source.id / width) + 1;
        let mut scope = machine(device).scope;
        scope.series.capability = capability;
        scope.series.channel = id(u128::from(source.id) + 1);
        scope.from = at(window.start);
        let mut inputs = Vec::new();
        for poll in samples.chunks_exact(usize::try_from(width).unwrap()) {
            let row = poll[offset];
            if row.series != source.id {
                continue;
            }
            let reading = match row.value {
                None => Reading::Unavailable,
                Some(value) => Reading::Available {
                    value: normalized(value),
                    target: target.map(|index| normalized(poll[index].value.unwrap())),
                    quality: Quality::Measured,
                },
            };
            inputs.push(Observation {
                series: scope.series,
                observed_at: at(row.second),
                id: id(u128::try_from(row.second).unwrap() + 1),
                reading,
            });
        }
        // In the fleet's first hour only devices 0..6 are printing.
        let phase = match workload {
            Workload::Idle => Phase::Idle,
            Workload::Fleet if device > 6 => Phase::Idle,
            Workload::Fleet | Workload::LongPrint => Phase::Print,
            Workload::Dryer => unreachable!("printer workloads only"),
        };
        channels.push(Channel {
            scope,
            phase,
            inputs,
        });
    }
    channels
}

enum Database {
    Local(tempfile::TempDir),
    Server(test_support::Postgres),
}

impl Database {
    async fn open(&self) -> Observations {
        let history = History {
            installation: id(80),
            timeline: id(81),
        };
        match self {
            Self::Local(dir) => Observations::sqlite(&dir.path().join("capture.db"), history).await,
            Self::Server(db) => Observations::postgres(&db.url, history).await,
        }
        .unwrap()
    }

    async fn bytes(&self, expected: usize) -> i64 {
        let (rows, graph_only, bytes): (i64, i64, i64) = match self {
            Self::Local(dir) => {
                let mut conn = SqliteConnectOptions::new()
                    .filename(dir.path().join("capture.db"))
                    .connect()
                    .await
                    .unwrap();
                sqlx::query_as(
                    "select count(*), count(*) filter (where graph and not detector and not archive),
                     (select page_count * page_size from pragma_page_count, pragma_page_size)
                     from observations",
                ).fetch_one(&mut conn).await.unwrap()
            }
            Self::Server(db) => sqlx::query_as(
                "select count(*), count(*) filter (where graph and not detector and not archive),
                 (select sum(pg_total_relation_size(relid))::bigint from pg_stat_user_tables)
                 from observations",
            )
            .fetch_one(&db.pool)
            .await
            .unwrap(),
        };
        assert_eq!(rows, i64::try_from(expected).unwrap());
        assert_eq!(graph_only, rows);
        bytes
    }
}

async fn register(
    owner: &Observations,
    channels: &[Channel],
    sampling: Sampling,
) -> (Recorder, Vec<ProducerGrant>) {
    let first = channels[0].scope;
    let series = first.series;
    owner
        .activate(series.source, None, series.generation)
        .await
        .unwrap();
    let (mut capture, admin) = host::recorder(owner).await;
    let mut edit = capture.policy().settings(&admin).await.unwrap();
    edit.configuration.workshop = Schedule::from([
        ((Phase::Idle, Purpose::History), sampling),
        ((Phase::Print, Purpose::History), sampling),
    ]);
    capture.apply(&admin, edit, first.from).await.unwrap();
    let mut grants = Vec::new();
    for channel in channels {
        let scope = channel.scope;
        let consumer = Consumer {
            scope,
            requirements: Vec::new(),
        };
        grants.push(
            capture
                .register(scope.series, vec![consumer], channel.phase, scope.from)
                .await
                .unwrap(),
        );
    }
    (capture, grants)
}

async fn verify(
    owner: &Observations,
    channel: &Channel,
    range: TimeRange,
    sampling: Sampling,
) -> usize {
    // All three slices start on the sampling grid, including both outage
    // edges. This oracle depends only on the source, never on receipts.
    let expected: Vec<_> = channel
        .inputs
        .iter()
        .copied()
        .filter(|row| match sampling {
            Sampling::Full => true,
            Sampling::IntervalSeconds(period) => {
                row.observed_at.timestamp() % i64::from(period.get()) == 0
            }
            Sampling::OnChange | Sampling::Off => unreachable!("full or interval trial"),
        })
        .collect();
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let grant = issuer.issue(channel.scope, ReadPurpose::History).unwrap();
    let reader = owner.reader(access);
    let raw = reader.range(&grant, range, NonZeroU32::MAX).await.unwrap();
    assert_eq!(
        raw.points,
        expected
            .iter()
            .copied()
            .map(HistoryPoint::Sample)
            .collect::<Vec<_>>()
    );
    // Four slots around the long-print outage: two means with unequal
    // weights, one explicit marker and one gap. Never average the means.
    let reduced = reader
        .range(&grant, range, NonZeroU32::new(4).unwrap())
        .await
        .unwrap();
    let gaps: Vec<_> = expected
        .windows(2)
        .filter(|pair| pair[0].reading == Reading::Unavailable)
        .map(|pair| CoverageGap {
            over: TimeRange::new(pair[0].observed_at, pair[1].observed_at).unwrap(),
            reason: GapReason::Outage,
        })
        .collect();
    assert_eq!(reduced.gaps, gaps);
    assert_eq!(reduced.points.len(), expected.len().min(4 - gaps.len()));
    assert_eq!(reduced.summary, raw.summary);
    let values: Vec<_> = expected
        .iter()
        .filter_map(|row| match row.reading {
            Reading::Available { value, .. } => Some(value.get()),
            Reading::Unavailable => None,
        })
        .collect();
    let stats = reduced.summary.unwrap();
    assert_eq!(stats.count.get(), u64::try_from(values.len()).unwrap());
    assert_eq!(
        stats.min.get(),
        values.iter().copied().reduce(f64::min).unwrap()
    );
    assert_eq!(
        stats.max.get(),
        values.iter().copied().reduce(f64::max).unwrap()
    );
    let mean = values.iter().sum::<f64>() / f64::from(u32::try_from(values.len()).unwrap());
    assert!((stats.mean.get() - mean).abs() < 1e-9);
    expected.len()
}

async fn reclaim(
    owner: &Observations,
    binding: GraphBinding,
    cutoff: DateTime<Utc>,
    selected: usize,
) -> u64 {
    let decision = PrinterRelease {
        series: binding.series,
        before: cutoff,
        all_consumers: &[binding],
    };
    let expected = u64::try_from(selected).unwrap();
    let mut total = 0;
    loop {
        let removed = owner.reclaim_printer(decision).await.unwrap();
        if removed == 0 {
            assert_eq!(total, expected, "{binding:?}");
            return total;
        }
        total += removed;
        assert!(total <= expected, "{binding:?} reclaimed too many rows");
    }
}

async fn record(capture: &mut Recorder, inputs: &[(&ProducerGrant, Observation)]) -> usize {
    let mut commits = 0;
    for &(grant, input) in inputs {
        match capture.submit(grant, input).await.unwrap() {
            Receipt::Committed => commits += 1,
            Receipt::Transient => (),
            Receipt::Duplicate => panic!("unique generated inputs"),
        }
    }
    commits
}

async fn trial(db: &Database, workload: Workload, window: Range<i64>, sampling: Sampling) {
    let owner = db.open().await;
    let channels = channels(workload, window.clone());
    let (mut capture, grants) = register(&owner, &channels, sampling).await;
    let mut inputs: Vec<_> = channels
        .iter()
        .zip(&grants)
        .flat_map(|(channel, grant)| channel.inputs.iter().map(move |input| (grant, *input)))
        .collect();
    inputs.sort_by_key(|(_, input)| input.observed_at);
    let baseline = db.bytes(0).await;
    let start = Instant::now();
    let commits = record(&mut capture, &inputs).await;
    let write = start.elapsed();
    let written = db.bytes(commits).await;
    let cutoff = at(window.end);
    let range = TimeRange::new(at(window.start), cutoff).unwrap();
    let mut selections = Vec::new();
    for channel in &channels {
        let count = verify(&owner, channel, range, sampling).await;
        selections.push((GraphBinding::from(channel.scope), count));
    }
    assert_eq!(
        commits,
        selections.iter().map(|(_, count)| count).sum::<usize>()
    );
    let start = Instant::now();
    for &(binding, _) in &selections {
        owner
            .expire_graph(binding, GraphExpiry::Before(cutoff))
            .await
            .unwrap();
    }
    let expiry = start.elapsed();
    let expired = db.bytes(commits).await;
    for channel in &channels {
        capture.retire(channel.scope.series, cutoff).await.unwrap();
    }
    let first = channels[0].scope.series;
    owner
        .activate(first.source, Some(first.generation), id(99))
        .await
        .unwrap();
    let retired = db.bytes(commits).await;
    let start = Instant::now();
    let mut removed = 0;
    for (binding, count) in selections {
        removed += reclaim(&owner, binding, cutoff, count).await;
    }
    let reclamation = start.elapsed();
    let reclaimed = db.bytes(0).await;
    let engine = match db {
        Database::Local(_) => "sqlite",
        Database::Server(_) => "postgres",
    };
    println!(
        "{engine} {} {window:?} {sampling:?} series={} inputs={} graph={commits} removed={removed} \
         write_ms={:.3} expiry_ms={:.3} reclaim_ms={:.3} baseline_bytes={baseline} \
         written_bytes={written} expired_bytes={expired} retired_bytes={retired} reclaimed_bytes={reclaimed}",
        workload.name(),
        channels.len(),
        inputs.len(),
        write.as_secs_f64() * 1e3,
        expiry.as_secs_f64() * 1e3,
        reclamation.as_secs_f64() * 1e3
    );
}

fn slices() -> impl Iterator<Item = (Workload, Range<i64>)> {
    Workload::ALL.into_iter().filter_map(|workload| {
        let window = match workload {
            Workload::Idle => 0..HOUR,
            Workload::LongPrint => {
                let outage = workload.session().unwrap().start + 15 * HOUR;
                outage - 240..outage + 360
            }
            Workload::Fleet => 0..240,
            Workload::Dryer => return None,
        };
        Some((workload, window))
    })
}

#[tokio::test]
#[ignore = "opt-in printer storage and recorder timings"]
async fn sqlite_printer_workloads() {
    for (workload, window) in slices() {
        for sampling in POLICIES {
            let db = Database::Local(tempfile::tempdir().unwrap());
            trial(&db, workload, window.clone(), sampling).await;
        }
    }
}

#[tokio::test]
#[ignore = "opt-in printer storage and recorder timings"]
async fn postgres_printer_workloads() {
    // Keep one disposable server alive across the fresh trial databases.
    let mut db = None;
    for (workload, window) in slices() {
        for sampling in POLICIES {
            let db = db.insert(Database::Server(test_support::postgres().await));
            trial(db, workload, window.clone(), sampling).await;
        }
    }
}
