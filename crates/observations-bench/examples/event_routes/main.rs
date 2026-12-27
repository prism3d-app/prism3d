//! Software-only event comparison. See docs/development/event-routing-benchmark.md.

mod broker;
mod fixture;
mod metrics;
mod store;

use std::path::Path;
use std::process::Command;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::time::{Duration, Instant};

use thiserror::Error;

use broker::Broker;
use fixture::{CHARGE, CORRECTION, Projection, Record, Source, readings, trace};
use store::Owners;

// Small enough for eight back-to-back notices to exceed either live queue.
const CAPACITY: usize = 4;

#[derive(Debug, Error)]
enum Error {
    #[error("usage: event_routes native|nats")]
    Usage,
    #[error("benchmark process or files")]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Store(#[from] store::Error),
    #[error(transparent)]
    Broker(#[from] broker::Error),
    #[error("native wake-up lost during serial measurement")]
    Notice,
    #[error("native receive")]
    Receive(#[from] mpsc::TryRecvError),
    #[error("unexpected delivery, checkpoint or fixture outcome: {0}")]
    Mismatch(&'static str),
    #[error("expected {expected:?}, received {record:?}")]
    Delivery { expected: Record, record: Record },
}

fn check(condition: bool, name: &'static str) -> Result<(), Error> {
    if !condition {
        return Err(Error::Mismatch(name));
    }
    Ok(())
}

#[derive(Clone, Copy, Debug)]
enum Mode {
    Native,
    Nats,
}

enum Route {
    Native(SyncSender<()>, Option<Receiver<()>>),
    Nats(Box<Broker>),
}

impl Mode {
    fn start(self, dir: &Path) -> Result<Route, Error> {
        match self {
            Self::Native => {
                let (tx, rx) = mpsc::sync_channel(CAPACITY);
                Ok(Route::Native(tx, Some(rx)))
            }
            Self::Nats => Ok(Route::Nats(Box::new(Broker::start(dir)?))),
        }
    }
}

impl Route {
    fn pid(&self) -> Option<u32> {
        match self {
            Self::Native(..) => None,
            Self::Nats(broker) => Some(broker.pid()),
        }
    }

    fn signal(&self) -> Result<(), Error> {
        match self {
            // Full or disconnected: discard the hint, never block the producer.
            Self::Native(tx, _) => {
                let _ = tx.try_send(());
            }
            Self::Nats(broker) => broker.signal()?,
        }
        Ok(())
    }

    fn notice(&mut self) -> Result<(), Error> {
        match self {
            Self::Native(_, rx) => {
                rx.as_ref().ok_or(Error::Notice)?.try_recv()?;
            }
            Self::Nats(broker) => broker.notice()?,
        }
        Ok(())
    }

    fn publish(&self, record: Record) -> Result<(), Error> {
        if let Self::Nats(broker) = self {
            broker.publish(record)?;
        }
        Ok(())
    }

    fn deliver(&self, db: &Owners, expected: Record) -> Result<(), Error> {
        match self {
            Self::Native(..) => db.catch_up(expected.source())?,
            Self::Nats(broker) => {
                let (record, msg) = broker.pull()?;
                if record != expected {
                    return Err(Error::Delivery { expected, record });
                }
                db.reader.apply(record)?;
                broker.ack(msg)?;
            }
        }
        Ok(())
    }

    fn disconnect(&mut self) -> Result<(), Error> {
        let queued = match self {
            Self::Native(_, rx) => rx.take().ok_or(Error::Notice)?.try_iter().count(),
            Self::Nats(broker) => {
                let count = broker.queued();
                broker.disconnect()?;
                count
            }
        };
        check(queued == CAPACITY, "slow consumer did not overflow")?;
        println!("slow,offered=8,received={queued}");
        Ok(())
    }
}

fn main() -> Result<(), Error> {
    let mode = match std::env::args().nth(1).as_deref() {
        Some("native") => Mode::Native,
        Some("nats") => Mode::Nats,
        Some("crash-child") => return Ok(store::crash_child()?),
        _ => return Err(Error::Usage),
    };
    println!("route={mode:?},sqlite={}", rusqlite::version());
    measure(mode)?;
    recover(mode)
}

fn measure(mode: Mode) -> Result<(), Error> {
    let dir = tempfile::tempdir()?;
    let start = Instant::now();
    let db = Owners::open(dir.path())?;
    let mut route = mode.start(dir.path())?;
    println!("startup_us={}", start.elapsed().as_micros());
    metrics::resources("ready", route.pid())?;
    std::thread::sleep(Duration::from_secs(1));
    metrics::resources("idle", route.pid())?;
    let before = metrics::bytes(dir.path())?;
    let mut notices = Vec::new();
    let mut durable = Vec::new();
    let run = Instant::now();
    for record in trace() {
        db.commit(record)?;
        let start = Instant::now();
        route.signal()?;
        route.notice()?;
        notices.push(start.elapsed());
        route.publish(record)?;
        route.deliver(&db, record)?;
        durable.push(start.elapsed());
    }
    let elapsed = run.elapsed();
    check(db.reader.state()? == Projection::expected(), "serial trace")?;
    metrics::resources("finished", route.pid())?;
    let after = metrics::bytes(dir.path())?;
    println!(
        "wall_us={},before_bytes={before},after_bytes={after}",
        elapsed.as_micros()
    );
    metrics::latency("live", &mut notices);
    metrics::latency("committed", &mut durable);
    Ok(())
}

fn after_crash(dir: &Path, route: &mut Route) -> Result<Owners, Error> {
    let status = Command::new(std::env::current_exe()?)
        .arg("crash-child")
        .current_dir(dir)
        .status()?;
    check(status.code() == Some(store::CRASH), "producer crash point")?;
    let start = Instant::now();
    if let Route::Nats(broker) = route {
        check(broker.count()? == 0, "unexpected publication after crash")?;
    }
    let db = Owners::open(dir)?;
    db.catch_up(Source::Job)?;
    check(
        db.reader.state()?.remaining_grams == [460, 500],
        "unpublished job",
    )?;
    println!("crash_recovery_us={}", start.elapsed().as_micros());
    Ok(db)
}

fn backlog(dir: &Path, mode: Mode, mut route: Route, db: Owners) -> Result<(Route, Owners), Error> {
    // Pause after sustained high power; then disconnect across an outage.
    for record in readings().take(13) {
        db.commit(record)?;
        route.signal()?;
        route.publish(record)?;
        if record.position == 8 {
            route.disconnect()?;
            resume(&route, &db, 8)?;
        }
    }
    drop(db);
    drop(route);
    let start = Instant::now();
    let route = mode.start(dir)?;
    let db = Owners::open(dir)?;
    let duplicates = resume(&route, &db, 13)?;
    println!(
        "restart_and_recover_us={},duplicates={duplicates}",
        start.elapsed().as_micros()
    );
    Ok((route, db))
}

fn resume(route: &Route, db: &Owners, tail: u32) -> Result<usize, Error> {
    let cursor = db.reader.state()?.cursor(Source::Power);
    let mut duplicates = 0;
    match route {
        Route::Native(..) => db.catch_up(Source::Power)?,
        Route::Nats(broker) => {
            // A killed server may have persisted messages but not its most
            // recent ack floor. The receiver's own checkpoint is authoritative.
            for _ in 0..tail {
                let (record, msg) = broker.pull()?;
                check(
                    readings()
                        .take_while(|r| r.position <= tail)
                        .any(|r| r == record),
                    "foreign backlog fact",
                )?;
                if record.position <= cursor {
                    duplicates += 1;
                }
                db.reader.apply(record)?;
                broker.ack(msg)?;
                if record.position == tail {
                    break;
                }
            }
        }
    }
    check(
        db.reader.state()?.cursor(Source::Power) == tail,
        "incomplete backlog",
    )?;
    Ok(duplicates)
}

fn recover(mode: Mode) -> Result<(), Error> {
    let dir = tempfile::tempdir()?;
    let mut route = mode.start(dir.path())?;
    let db = after_crash(dir.path(), &mut route)?;
    let (mut route, db) = backlog(dir.path(), mode, route, db)?;
    for record in readings().skip(13) {
        db.commit(record)?;
        route.signal()?;
        route.notice()?;
        route.publish(record)?;
        route.deliver(&db, record)?;
    }
    db.commit(CORRECTION)?;
    let backup = tempfile::tempdir()?;
    db.snapshot(dir.path(), backup.path())?;
    let db = Owners::open(dir.path())?;
    if let Route::Nats(broker) = &mut route {
        broker.refuse_publish(CORRECTION)?;
    }
    db.reader.refuse_update(CORRECTION)?;
    drop(db);
    let start = Instant::now();
    let db = Owners::open(dir.path())?;
    db.catch_up(Source::Job)?;
    check(
        db.reader.state()? == Projection::expected(),
        "pressure recovery",
    )?;
    println!("pressure_recovery_us={}", start.elapsed().as_micros());
    drop(route);
    restore(mode, backup.path())
}

fn restore(mode: Mode, backup: &Path) -> Result<(), Error> {
    let start = Instant::now();
    let route = mode.start(backup)?;
    let db = Owners::open(backup)?;
    check(
        db.reader.state()?.remaining_grams == [460, 500],
        "snapshot checkpoint",
    )?;
    db.catch_up(Source::Job)?;
    let state = db.reader.state()?;
    check(state == Projection::expected(), "restored state")?;
    println!("restore_and_recover_us={}", start.elapsed().as_micros());
    // Explicitly deliver stale and duplicate facts, not just wake-ups.
    for record in [CHARGE, CORRECTION, trace().next().ok_or(Error::Notice)?] {
        match &route {
            Route::Native(..) => db.reader.apply(record)?,
            Route::Nats(_) => {
                route.publish(record)?;
                route.deliver(&db, record)?;
            }
        }
        check(db.reader.state()? == state, "duplicate delivery")?;
    }
    println!("verified={state:?}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_native_notices_cannot_erase_the_outage_or_repeat_the_job() {
        let dir = tempfile::tempdir().unwrap();
        let db = Owners::open(dir.path()).unwrap();
        let route = Mode::Native.start(dir.path()).unwrap();
        db.commit(CHARGE).unwrap();
        db.catch_up(Source::Job).unwrap();
        let (_, db) = backlog(dir.path(), Mode::Native, route, db).unwrap();
        for record in readings().skip(13).chain([CORRECTION]) {
            db.commit(record).unwrap();
        }
        db.catch_up(Source::Power).unwrap();
        db.catch_up(Source::Job).unwrap();
        db.reader.apply(CHARGE).unwrap();
        assert_eq!(db.reader.state().unwrap(), Projection::expected());
    }
}
