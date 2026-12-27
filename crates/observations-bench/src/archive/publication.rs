//! Stop a writer mid-frame or on either side of a same-directory manifest rename.

use std::fs;
use std::ops::Range;
use std::path::Path;
use std::process::{Command, exit};
use std::time::Instant;

use crate::graph::ms;
use crate::report;
use crate::workload::{Sample, Workload};

use super::{
    Codec, Error, FORMATS, INDEX, Manifest, WIDTHS, build_index, chunk_path, codec, cut,
    write_chunks, write_manifest,
};

const CAPTURE: &str = "capture";
const PENDING: &str = "index.pending";
// Distinguish a deliberate exit without Rust cleanup from success or an I/O failure.
const INTERRUPTED: i32 = 78;
// The third frame is nonempty for both sessions at both widths.
const ACTIVE: usize = 2;

#[derive(Clone, Copy, Eq, PartialEq)]
enum Point {
    Torn,
    Staged,
    Published,
}

impl Point {
    const ALL: [Self; 3] = [Self::Torn, Self::Staged, Self::Published];

    fn name(self) -> &'static str {
        match self {
            Self::Torn => "torn",
            Self::Staged => "staged",
            Self::Published => "published",
        }
    }
}

struct Trial {
    workload: Workload,
    range: Range<i64>,
    format: Codec,
    width: i64,
}

pub(crate) fn run(cases: &[Workload]) -> Result<(), Error> {
    report::line(format_args!(
        "columns,archive_recovery,workload,format,chunk_seconds,exit_point,chunks,verified_records,bytes,published_records,verify_ms"
    ))?;
    for &workload in cases {
        let Some(range) = workload.session() else {
            continue;
        };
        let source = workload.samples(range.clone());
        for trial in variants(workload, range) {
            for point in Point::ALL {
                trial.replay(point, &source)?;
            }
        }
    }
    Ok(())
}

fn variants(workload: Workload, range: Range<i64>) -> impl Iterator<Item = Trial> {
    FORMATS.into_iter().flat_map(move |format| {
        let range = range.clone();
        WIDTHS.into_iter().map(move |width| Trial {
            workload,
            range: range.clone(),
            format,
            width,
        })
    })
}

pub(crate) fn child(name: &str, format: &str, width: &str, point: &str) -> Result<(), Error> {
    let workload = Workload::ALL
        .into_iter()
        .find(|case| case.name() == name)
        .ok_or(Error::Trial)?;
    let trial = variants(workload, workload.session().ok_or(Error::Trial)?)
        .find(|trial| trial.format.name() == format && trial.width.to_string() == width)
        .ok_or(Error::Trial)?;
    if point == "active" {
        return trial.interrupt_frame();
    }
    let point = Point::ALL
        .into_iter()
        .find(|candidate| candidate.name() == point)
        .ok_or(Error::Trial)?;
    // Even a direct invocation of the internal command must not replace existing files.
    let dir = Path::new(CAPTURE);
    fs::create_dir(dir)?;
    let source = workload.samples(trial.range.clone());
    let manifest = write_chunks(
        dir,
        workload,
        trial.range,
        &source,
        trial.format,
        trial.width,
    )?;
    let bytes = serde_json::to_vec(&manifest)?;
    let pending = dir.join(PENDING);
    match point {
        Point::Torn => write_manifest(&pending, &bytes[..bytes.len() / 2])?,
        Point::Staged | Point::Published => write_manifest(&pending, &bytes)?,
    };
    if point == Point::Published {
        fs::rename(pending, dir.join(INDEX))?;
    }
    exit(INTERRUPTED)
}

impl Trial {
    fn interrupt_frame(&self) -> Result<(), Error> {
        let dir = Path::new(CAPTURE);
        fs::create_dir(dir)?;
        let mut start = self.range.start;
        for index in 0..ACTIVE {
            let rows = self.workload.samples(start..start + self.width);
            self.format.write(&chunk_path(dir, index), &rows)?;
            start += self.width;
        }
        let rows = self.workload.samples(start..start + self.width / 2);
        let _unfinished = self.format.open_chunk(&chunk_path(dir, ACTIVE), &rows)?;
        // process::exit skips GzEncoder::drop, so there is no valid gzip trailer.
        exit(INTERRUPTED)
    }

    fn launch(&self, dir: &Path, point: &str) -> Result<(), Error> {
        let status = Command::new(std::env::current_exe()?)
            .current_dir(dir)
            .args([
                "archive-child",
                self.workload.name(),
                self.format.name(),
                &self.width.to_string(),
                point,
            ])
            .status()?;
        if status.code() != Some(INTERRUPTED) {
            return Err(Error::ChildExit);
        }
        Ok(())
    }

    fn replay(&self, point: Point, source: &[Sample]) -> Result<(), Error> {
        let dir = tempfile::tempdir()?;
        self.launch(dir.path(), point.name())?;
        let capture = dir.path().join(CAPTURE);
        let timer = Instant::now();
        let expected = build_index(
            self.workload,
            self.range.clone(),
            self.format,
            self.width,
            |index, _| Ok(fs::metadata(chunk_path(&capture, index))?.len()),
        )?;
        let (published, bytes) = inspect(&capture, &expected, point)?;
        // Without a published index only the benchmark knows the layout and identity.
        let index = published.as_ref().unwrap_or(&expected);
        let (frames, chunks, rows) = index.select(&capture, self.range.clone())?;
        if rows != source {
            return Err(Error::DifferentReadback("interrupted writer"));
        }
        let verify = timer.elapsed();
        report::line(format_args!(
            "archive_recovery,{},{},{},{},{},{},{},{},{:.3}",
            self.workload.name(),
            self.format.name(),
            self.width,
            point.name(),
            chunks,
            rows.len(),
            frames + bytes,
            if published.is_some() { rows.len() } else { 0 },
            ms(verify)
        ))?;
        Ok(())
    }
}

/// Audit the known fixture prefix. No published inventory means no complete session.
pub(super) fn unfinished(
    workload: Workload,
    format: Codec,
    width: i64,
    source: &[Sample],
) -> Result<(usize, u64), Error> {
    let dir = tempfile::tempdir()?;
    let trial = Trial {
        workload,
        range: workload.session().ok_or(Error::Trial)?,
        format,
        width,
    };
    trial.launch(dir.path(), "active")?;
    verify_unfinished(&dir.path().join(CAPTURE), &trial, source)
}

fn verify_unfinished(
    capture: &Path,
    trial: &Trial,
    source: &[Sample],
) -> Result<(usize, u64), Error> {
    if capture.join(INDEX).try_exists()? || capture.join(PENDING).try_exists()? {
        return Err(Error::Publication);
    }
    let mut verified = 0;
    let mut start = trial.range.start;
    for index in 0..ACTIVE {
        let rows = trial.format.read(&chunk_path(capture, index))?;
        if rows != cut(source, start..start + trial.width) {
            return Err(Error::DifferentReadback("prefix before active chunk"));
        }
        verified += rows.len();
        start += trial.width;
    }
    let active = chunk_path(capture, ACTIVE);
    let bytes = fs::metadata(&active)?.len();
    match trial.format.read(&active) {
        Err(codec::Error::Io(e)) if bytes > 0 && e.kind() == std::io::ErrorKind::UnexpectedEof => {
            Ok((verified, bytes))
        }
        _ => Err(Error::Truncation),
    }
}

fn inspect(
    dir: &Path,
    expected: &Manifest,
    point: Point,
) -> Result<(Option<Manifest>, u64), Error> {
    let index = dir.join(INDEX);
    let pending = dir.join(PENDING);
    let bytes = serde_json::to_vec(expected)?;
    let (path, wanted) = match point {
        Point::Torn => (&pending, &bytes[..bytes.len() / 2]),
        Point::Staged => (&pending, bytes.as_slice()),
        Point::Published => (&index, bytes.as_slice()),
    };
    let visible = index.try_exists()?;
    let staged = pending.try_exists()?;
    if (visible, staged) != (point == Point::Published, point != Point::Published) {
        return Err(Error::Publication);
    }
    let size = fs::metadata(path)?.len();
    if usize::try_from(size) != Ok(wanted.len()) {
        return Err(Error::Publication);
    }
    let actual = fs::read(path)?;
    if actual != wanted {
        return Err(Error::Publication);
    }
    let published = visible
        .then(|| serde_json::from_slice(&actual))
        .transpose()?;
    Ok((published, size))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::archive::Chunk;

    #[test]
    fn interruption_evidence_requires_the_right_prefix_and_an_unfinished_frame() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        let trial = Trial {
            workload: Workload::Dryer,
            range: 0..1800,
            format: Codec::FixedLe,
            width: 600,
        };
        let rows = trial.workload.samples(trial.range.clone());
        for (i, start) in [0, 600, 1200].into_iter().enumerate() {
            trial
                .format
                .write(&chunk_path(path, i), cut(&rows, start..start + 600))
                .unwrap();
        }
        // A cleanly closed third frame would make this an invalid crash trial.
        assert!(matches!(
            verify_unfinished(path, &trial, &rows),
            Err(Error::Truncation)
        ));
        assert!(matches!(
            verify_unfinished(path, &trial, &rows[1..]),
            Err(Error::DifferentReadback(_))
        ));
        fs::write(path.join(INDEX), []).unwrap();
        assert!(matches!(
            verify_unfinished(path, &trial, &rows),
            Err(Error::Publication)
        ));
    }

    #[test]
    fn final_name_does_not_make_a_partial_or_wrong_manifest_valid() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(INDEX);
        let expected = Manifest {
            format: Codec::FixedLe,
            range: 0..600,
            series: Workload::Dryer.series(),
            chunks: vec![Chunk {
                range: 0..600,
                bytes: 123,
            }],
        };
        let bytes = serde_json::to_vec(&expected).unwrap();
        fs::write(&path, &bytes[..bytes.len() / 2]).unwrap();
        assert!(matches!(
            inspect(dir.path(), &expected, Point::Published),
            Err(Error::Publication)
        ));
        fs::write(&path, bytes).unwrap();
        assert!(matches!(
            inspect(dir.path(), &expected, Point::Staged),
            Err(Error::Publication)
        ));
        let wrong = Manifest {
            range: 0..601,
            ..expected
        };
        assert!(matches!(
            inspect(dir.path(), &wrong, Point::Published),
            Err(Error::Publication)
        ));
    }
}
