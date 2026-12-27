//! Compare every chart with delivered readings, then audit both physical tiers.

use std::collections::BTreeMap;
use std::ops::Range;

use rusqlite::Connection;

use super::{Batch, DELAY, Error, Plan, Probe, Trial, generated, hours};
use crate::layout::{MINUTE, Summary, Window, buckets};
use crate::sqlite;
use crate::workload::{DAY, HOUR, Sample, Workload};

type Bins = BTreeMap<(u32, i64), Summary>;

pub(super) struct Charts {
    workload: Workload,
    short: Bins,
    long: Bins,
}

impl Charts {
    pub(super) fn new(workload: Workload) -> Self {
        Self {
            workload,
            short: Bins::new(),
            long: Bins::new(),
        }
    }

    pub(super) fn add(&mut self, batch: &Batch) {
        let series = self.workload.first_device_series();
        for (window, bins) in [
            (Window::Hours6, &mut self.short),
            (Window::Days7, &mut self.long),
        ] {
            let width = window.resolution();
            let range = window.range(batch.start + HOUR);
            bins.retain(|&(_, bin), _| bin * width >= range.start);
            let selected = |row: &&Sample| row.series < series && range.contains(&row.second);
            for row in batch.current.iter().chain(&batch.late).filter(selected) {
                bins.entry((row.series, row.second / width))
                    .or_default()
                    .add(row.value);
            }
        }
    }

    pub(super) fn check(&self, probe: &Probe) -> Result<(), Error> {
        let expected = match probe.window {
            Window::Hours6 => &self.short,
            Window::Days7 => &self.long,
        };
        let actual = probe.points.iter().map(|p| ((p.series, p.bin), p.summary));
        if !actual.eq(expected.iter().map(|(&key, &value)| (key, value))) {
            return Err(Error::DifferentResults(self.workload.name()));
        }
        Ok(())
    }
}

#[derive(Default)]
pub(super) struct Rows {
    pub raw: usize,
    pub minutes: usize,
    pub overlay: usize,
    pub unavailable: usize,
}

type Minutes = BTreeMap<(i64, u32), Summary>;

fn expected_minutes(plan: Plan, start: i64, end: i64, source: &[Sample]) -> Minutes {
    if !matches!(plan, Plan::Tiered) || start + DAY >= end {
        return Minutes::new();
    }
    // The delayed tick wasn't present when this hour was sealed.
    let split = source.partition_point(|row| row.second == start);
    let mut folded = buckets(&source[split..]);
    folded.retain(|_, s| s.received > 1 && s.received == s.valid);
    folded
}

/// Only late ticks may coexist with a folded minute. The newest delayed
/// ticks have not arrived yet and must not appear in either tier.
fn expected_raw(second: i64, start: i64, end: i64, sealed: bool) -> bool {
    if second == start {
        start + DELAY < end
    } else {
        !sealed
    }
}

fn check_minutes(
    minutes: &mut Option<rusqlite::Rows<'_>>,
    expected: &Minutes,
    workload: Workload,
) -> Result<(), Error> {
    let mismatch = || Error::WrongRetention(workload.name());
    for (&(second, series), &summary) in expected {
        let row = minutes
            .as_mut()
            .ok_or_else(mismatch)?
            .next()?
            .ok_or_else(mismatch)?;
        if (row.get(0)?, row.get(1)?, sqlite::summary(row)?) != (series, second, summary) {
            return Err(mismatch());
        }
    }
    Ok(())
}

/// Stream all series in time order. An unbounded SELECT also catches expired
/// rows, a leaked future batch or an extra summary outside the chart windows.
pub(super) fn retained(db: &Connection, trial: Trial, range: Range<i64>) -> Result<Rows, Error> {
    let mut samples = db.prepare("SELECT series,t,value FROM graph ORDER BY t,series")?;
    let mut raw = samples.query([])?;
    let mut summaries = match trial.plan {
        Plan::Uniform(_) => None,
        Plan::Tiered => Some(db.prepare(
            "SELECT series,t,received,valid,total,lo,hi FROM minutes ORDER BY t,series",
        )?),
    };
    let mut minutes = summaries.as_mut().map(|s| s.query([])).transpose()?;
    let mut rows = Rows::default();
    let mismatch = || Error::WrongRetention(trial.workload.name());
    let end = range.end;
    for start in hours(range) {
        let source = generated(trial.workload, start..start + HOUR);
        let folded = expected_minutes(trial.plan, start, end, &source);
        check_minutes(&mut minutes, &folded, trial.workload)?;
        rows.minutes += folded.len();
        for sample in source {
            let sealed = folded.contains_key(&(sample.second / MINUTE * MINUTE, sample.series));
            if !expected_raw(sample.second, start, end, sealed) {
                continue;
            }
            rows.overlay += usize::from(sealed);
            let row = raw.next()?.ok_or_else(mismatch)?;
            let actual = Sample {
                series: row.get(0)?,
                second: row.get(1)?,
                value: row.get(2)?,
            };
            if actual != sample {
                return Err(mismatch());
            }
            rows.raw += 1;
            rows.unavailable += usize::from(sample.value.is_none());
        }
    }
    if raw.next()?.is_some()
        || minutes
            .as_mut()
            .map(|s| s.next())
            .transpose()?
            .flatten()
            .is_some()
    {
        return Err(mismatch());
    }
    Ok(rows)
}
