//! Independent owner files. Only the benchmark orchestrator holds all three.

use std::fs;
use std::path::Path;

use rusqlite::{Connection, ErrorCode, params};
use thiserror::Error;

use super::fixture::{self, CHARGE, Projection, Record, Source};

const POWER: &str = "observations.sqlite";
const JOB: &str = "machines.sqlite";
const READER: &str = "filament.sqlite";
pub(super) const CRASH: i32 = 77;

#[derive(Debug, Error)]
pub(super) enum Error {
    #[error("owner database")]
    Sql(#[from] rusqlite::Error),
    #[error("fixture files")]
    Io(#[from] std::io::Error),
    #[error("fixture serialization")]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Replay(#[from] fixture::Error),
    #[error("expected a full receiver file and unchanged checkpoint")]
    Pressure,
    #[error("checkpoint {cursor} ahead of owner tail {tail}")]
    Ahead { cursor: u32, tail: u32 },
}

fn open(path: &Path) -> Result<Connection, Error> {
    let db = Connection::open(path)?;
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;")?;
    Ok(db)
}

pub(super) struct History(Connection);

impl History {
    fn open(path: &Path) -> Result<Self, Error> {
        let db = open(path)?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS facts(pos INTEGER PRIMARY KEY, fact BLOB NOT NULL)",
        )?;
        Ok(Self(db))
    }

    pub fn commit(&self, record: Record) -> Result<(), Error> {
        self.0.execute(
            "INSERT INTO facts VALUES (?1,?2)",
            params![record.position, serde_json::to_vec(&record.fact)?],
        )?;
        Ok(())
    }

    fn read(&self, position: u32) -> Result<Record, Error> {
        let bytes: Vec<u8> =
            self.0
                .query_row("SELECT fact FROM facts WHERE pos=?1", [position], |row| {
                    row.get(0)
                })?;
        Ok(Record {
            position,
            fact: serde_json::from_slice(&bytes)?,
        })
    }

    fn tail(&self) -> Result<u32, Error> {
        Ok(self
            .0
            .query_row("SELECT coalesce(max(pos),0) FROM facts", [], |row| {
                row.get(0)
            })?)
    }
}

pub(super) struct Reader(Connection);

impl Reader {
    fn open(path: &Path) -> Result<Self, Error> {
        let db = open(path)?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS checkpoint(id INTEGER PRIMARY KEY, state BLOB NOT NULL)",
        )?;
        db.execute(
            "INSERT OR IGNORE INTO checkpoint VALUES (1,?1)",
            [serde_json::to_vec(&Projection::empty())?],
        )?;
        Ok(Self(db))
    }

    pub fn state(&self) -> Result<Projection, Error> {
        let bytes: Vec<u8> =
            self.0
                .query_row("SELECT state FROM checkpoint WHERE id=1", [], |row| {
                    row.get(0)
                })?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    pub fn apply(&self, record: Record) -> Result<(), Error> {
        let tx = self.0.unchecked_transaction()?;
        let mut state = self.state()?;
        if state.accept(record)? {
            tx.execute(
                "UPDATE checkpoint SET state=?1 WHERE id=1",
                [serde_json::to_vec(&state)?],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    // Force an actual SQLITE_FULL *after* the checkpoint update, without
    // exhausting the host volume. Reopening clears this connection-local fault.
    pub fn refuse_update(&self, record: Record) -> Result<(), Error> {
        let before = self.state()?;
        self.0.execute_batch(
            "CREATE TEMP TRIGGER grow AFTER UPDATE ON checkpoint BEGIN
                 INSERT INTO checkpoint VALUES (2,zeroblob(65536));
             END;
             PRAGMA max_page_count=1;",
        )?;
        match self.apply(record) {
            Err(Error::Sql(e))
                if e.sqlite_error_code() == Some(ErrorCode::DiskFull)
                    && self.state()? == before =>
            {
                Ok(())
            }
            Err(e) => Err(e),
            Ok(()) => Err(Error::Pressure),
        }
    }
}

pub(super) struct Owners {
    power: History,
    job: History,
    pub reader: Reader,
}

impl Owners {
    pub fn open(dir: &Path) -> Result<Self, Error> {
        Ok(Self {
            power: History::open(&dir.join(POWER))?,
            job: History::open(&dir.join(JOB))?,
            reader: Reader::open(&dir.join(READER))?,
        })
    }

    fn history(&self, source: Source) -> &History {
        match source {
            Source::Power => &self.power,
            Source::Job => &self.job,
        }
    }

    pub fn commit(&self, record: Record) -> Result<(), Error> {
        self.history(record.source()).commit(record)
    }

    pub fn catch_up(&self, source: Source) -> Result<(), Error> {
        let cursor = self.reader.state()?.cursor(source);
        let history = self.history(source);
        let tail = history.tail()?;
        if cursor > tail {
            return Err(Error::Ahead { cursor, tail });
        }
        for position in cursor + 1..=tail {
            self.reader.apply(history.read(position)?)?;
        }
        Ok(())
    }

    pub fn snapshot(self, dir: &Path, to: &Path) -> Result<(), Error> {
        // No other writers. Closing the last handle checkpoints the WAL.
        for db in [self.power.0, self.job.0, self.reader.0] {
            db.close().map_err(|(_, error)| error)?;
        }
        for name in [POWER, JOB, READER] {
            fs::copy(dir.join(name), to.join(name))?;
        }
        Ok(())
    }
}

pub(super) fn crash_child() -> Result<(), Error> {
    // Never open a pre-existing file if the internal command is invoked directly.
    fs::File::create_new(JOB)?;
    let history = History::open(Path::new(JOB))?;
    history.commit(CHARGE)?;
    std::process::exit(CRASH)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fixture::CORRECTION;

    #[test]
    fn correction_cannot_skip_an_unseen_charge() {
        let dir = tempfile::tempdir().unwrap();
        let db = Owners::open(dir.path()).unwrap();
        assert!(matches!(
            db.reader.apply(CORRECTION),
            Err(Error::Replay(fixture::Error::Gap { cursor: 0, .. }))
        ));
        assert_eq!(db.reader.state().unwrap(), Projection::empty());
    }

    #[test]
    fn older_owner_image_cannot_rewind_the_reader() {
        let dir = tempfile::tempdir().unwrap();
        let db = Owners::open(dir.path()).unwrap();
        db.reader.apply(CHARGE).unwrap();
        assert!(matches!(
            db.catch_up(Source::Job),
            Err(Error::Ahead { cursor: 1, tail: 0 })
        ));
    }

    #[test]
    fn a_full_checkpoint_rolls_back_the_correction_and_cursor_together() {
        let dir = tempfile::tempdir().unwrap();
        let db = Owners::open(dir.path()).unwrap();
        db.commit(CHARGE).unwrap();
        db.commit(CORRECTION).unwrap();
        db.reader.apply(CHARGE).unwrap();
        db.reader.refuse_update(CORRECTION).unwrap();
        drop(db);
        let db = Owners::open(dir.path()).unwrap();
        assert_eq!(db.reader.state().unwrap().remaining_grams, [460, 500]);
        db.catch_up(Source::Job).unwrap();
        db.reader.apply(CHARGE).unwrap();
        db.reader.apply(CORRECTION).unwrap();
        assert_eq!(db.reader.state().unwrap().remaining_grams, [500, 440]);
    }
}
