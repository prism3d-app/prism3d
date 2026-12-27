//! One script feeds either layout. Run each in a fresh cluster so WAL,
//! postmaster memory and crash recovery belong to just that trial.

use std::io::{self, Write};

use crate::layout::{Layout, MINUTE, Window};
use crate::workload::{DAY, END, HOUR, Workload};

use super::sample_rows;

pub(crate) fn churn(out: &mut impl Write, cases: &[Workload]) -> io::Result<()> {
    writeln!(
        out,
        r"\set ON_ERROR_STOP on
           \set QUIET on
           \if :{{?tiered}}
           \else
             \set tiered false
           \endif
           CREATE EXTENSION dblink;
           SELECT 'pg_version', current_setting('server_version'), current_setting('fsync'),
                  current_setting('synchronous_commit'), current_setting('autovacuum'),
                  current_setting('shared_buffers');"
    )?;
    for (index, &workload) in cases.iter().enumerate() {
        if index != 0 {
            writeln!(out, "DROP SCHEMA trial CASCADE;")?;
        }
        setup(out, workload)?;
        let (mut received, mut expired) = (0, 0);
        for hour in 0..END / HOUR {
            let start = hour * HOUR;
            let count = batch(out, workload, start)?;
            received += count;
            if start < DAY {
                expired += count;
            }
        }
        finish(out, received, expired)?;
    }
    out.flush()
}

fn setup(out: &mut impl Write, workload: Workload) -> io::Result<()> {
    writeln!(
        out,
        r"\set workload {}
           CREATE SCHEMA trial;
           SET search_path = trial, public;
           CREATE TABLE samples ({});
           CREATE INDEX samples_time ON samples(t);
           CREATE TYPE chart_point AS (series int, bin bigint, received bigint, valid bigint,
                                       total bigint, lo int, hi int);
           CREATE VIEW raw AS
             SELECT series, t, 1 AS received, (value IS NOT NULL)::int AS valid,
                    coalesce(value, 0)::bigint AS total, value AS lo, value AS hi FROM samples;
           \if :tiered
             \set layout tiered-24h
             CREATE TABLE minutes ({});
             CREATE INDEX minutes_time ON minutes(t);
             CREATE VIEW history AS TABLE raw UNION ALL TABLE minutes;
             CREATE VIEW graph AS TABLE history;
             CREATE FUNCTION chart(bigint, integer, bigint, bigint)
               RETURNS SETOF chart_point LANGUAGE sql STABLE AS $$ {} $$;
           \else
             \set layout samples
             CREATE VIEW history AS TABLE raw;
             CREATE VIEW graph AS TABLE samples;
             CREATE FUNCTION chart(bigint, integer, bigint, bigint)
               RETURNS SETOF chart_point LANGUAGE sql STABLE AS $$ {} $$;
           \endif",
        workload.name(),
        Layout::Samples.columns(),
        Layout::Buckets.columns(),
        Layout::Buckets.read_sql(),
        Layout::Samples.read_sql(),
    )?;
    out.write_all(include_bytes!("measure.sql"))?;
    writeln!(
        out,
        r"SELECT pg_current_wal_insert_lsn() AS initial_lsn \gset"
    )
}

fn batch(out: &mut impl Write, workload: Workload, start: i64) -> io::Result<usize> {
    let probe = start >= Window::Days7.seconds();
    write!(out, "SELECT ")?;
    if probe {
        // Dispatch both queries and start the write clock in one round trip.
        // Otherwise even a single psql round trip can outlast the short read.
        for window in [Window::Days7, Window::Hours6] {
            writeln!(
                out,
                "dblink_send_query('reader{hours}', 'SELECT * FROM probe({}, {}, {}, {})')
                   AS sent{hours},",
                window.resolution(),
                workload.first_device_series(),
                window.range(start).start,
                start,
                hours = window.seconds() / HOUR,
            )?;
        }
    }
    writeln!(
        out,
        r"clock_timestamp() AS started \gset
          BEGIN;
          COPY samples FROM STDIN;"
    )?;
    let count = sample_rows(out, &workload.samples(start..start + HOUR))?;
    writeln!(out, "\\.")?;
    if start >= DAY {
        let low = start - DAY;
        writeln!(
            out,
            r"\if :tiered
               WITH folded AS (
                 INSERT INTO minutes
                 SELECT series, t / {MINUTE} * {MINUTE}, count(*), count(value), sum(value),
                        min(value), max(value)
                   FROM samples WHERE t >= {low} AND t < {high}
                  GROUP BY series, t / {MINUTE}
                 HAVING count(*) > 1 AND count(*) = count(value)
                 RETURNING series, t
               )
               DELETE FROM samples s USING folded f
                WHERE s.t >= {low} AND s.t < {high} AND s.series = f.series
                  AND s.t / {MINUTE} * {MINUTE} = f.t;
             \endif",
            high = low + HOUR,
        )?;
    }
    writeln!(
        out,
        "COMMIT;
         INSERT INTO writes(boundary, started, finished)
         VALUES ({start}, :'started', clock_timestamp());"
    )?;
    if probe {
        for window in Window::ALL {
            writeln!(out, "CALL collect({start}, {});", window.seconds() / HOUR)?;
        }
    }
    Ok(count)
}

fn finish(out: &mut impl Write, received: usize, expired: usize) -> io::Result<()> {
    writeln!(
        out,
        r"SELECT pg_current_wal_insert_lsn() AS loaded_lsn \gset
          SELECT *, graph_bytes() AS bytes FROM inventory \gset loaded_
          SELECT clock_timestamp() AS started \gset"
    )?;
    for hour in 0..DAY / HOUR {
        writeln!(
            out,
            r"BEGIN;
              DELETE FROM samples WHERE t >= {low} AND t < {high};
              \if :tiered
                DELETE FROM minutes WHERE t >= {low} AND t < {high};
              \endif
              COMMIT;",
            low = hour * HOUR,
            high = (hour + 1) * HOUR,
        )?;
    }
    writeln!(
        out,
        r"SELECT clock_timestamp() AS finished, pg_current_wal_insert_lsn() AS pruned_lsn \gset
          SELECT * FROM inventory \gset retained_
          SELECT :loaded_inputs = {received} AND :retained_inputs = {remaining}
                 AND :retained_oldest >= {DAY} AS correct \gset
          \if :correct
          \else
            DO $$ BEGIN RAISE EXCEPTION 'pruned wrong coverage'; END $$;
          \endif",
        remaining = received - expired
    )?;
    out.write_all(include_bytes!("report.sql"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_short_output_during_setup_ingest_or_pruning_never_reports_a_complete_trial() {
        let emit = |mut destination: &mut [u8]| {
            setup(&mut destination, Workload::Dryer)?;
            batch(&mut destination, Workload::Dryer, END - HOUR)?;
            finish(&mut destination, 480, 0)?;
            Ok::<_, io::Error>(destination.len())
        };
        let mut buffer = vec![0; 64 * 1024];
        let remaining = emit(&mut buffer).unwrap();
        let size = buffer.len() - remaining;
        for capacity in (0..size).step_by(64) {
            let error = emit(&mut buffer[..capacity]).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::WriteZero);
        }
    }
}
