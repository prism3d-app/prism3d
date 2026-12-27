//! A selective read gets one budget for the whole request, not one per frame.

use std::fs::File;
use std::io::{self, Read, Write};
use std::ops::Range;
use std::sync::Arc;
use std::sync::mpsc::{RecvTimeoutError, sync_channel};
use std::thread;
use std::time::{Duration, Instant};

use crate::graph::ms;
use crate::report;
use crate::workload::{Sample, Workload};

use super::{
    Codec, Error, FORMATS, INDEX, Manifest, WIDTHS, build_index, chunk_path, cut, publication,
    selection,
};

// Trial ceilings, not product defaults: fit a 180-entry index and one dense
// JSONL hour. Bound the caller's wait even if a file read blocks.
const INDEX_BYTES: u64 = 64 * 1024;
const DECODED_BYTES: u64 = 1024 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(2);

struct Selected {
    rows: Vec<Sample>,
    chunks: usize,
    decoded: u64,
    bytes: u64,
}

pub(crate) fn run(cases: &[Workload]) -> Result<(), Error> {
    report::line(format_args!(
        "columns,archive_bounds,workload,format,chunk_seconds,cache_hint,selected_chunks,selected_records,unavailable,decoded_bytes,bytes_read,select_ms,verified_prefix_records,unfinished_bytes,published_records"
    ))?;
    for &workload in cases {
        let Some(session) = workload.session() else {
            continue;
        };
        let source = workload.samples(session.clone());
        for format in FORMATS {
            for width in WIDTHS {
                trial(workload, &source, session.clone(), format, width)?;
            }
        }
    }
    Ok(())
}

fn trial(
    workload: Workload,
    source: &[Sample],
    session: Range<i64>,
    format: Codec,
    width: i64,
) -> Result<(), Error> {
    let dir = Arc::new(tempfile::tempdir()?);
    let path = dir.path();
    let range = selection(workload, session.start);
    let index = build_index(workload, session, format, width, |i, interval| {
        let bytes = format.encode(cut(source, interval))?;
        Ok(stage(File::create_new(chunk_path(path, i))?, &bytes)?)
    })?;
    stage(
        File::create_new(path.join(INDEX))?,
        &serde_json::to_vec(&index)?,
    )?;
    let expected = cut(source, range.clone());
    // Retain the private fixture until both the reader and the timer are done.
    let folder = Arc::clone(&dir);
    let started = Instant::now();
    let read = timed(READ_TIMEOUT, move || {
        select(&folder, workload, range, DECODED_BYTES)
    })?;
    let elapsed = started.elapsed();
    if read.rows != expected {
        return Err(Error::DifferentReadback("bounded selection"));
    }
    let unavailable = read.rows.iter().filter(|row| row.value.is_none()).count();
    let (prefix, unfinished) = publication::unfinished(workload, format, width, source)?;
    report::line(format_args!(
        "archive_bounds,{},{},{width},{},{},{},{unavailable},{},{},{:.3},{prefix},{unfinished},0",
        workload.name(),
        format.name(),
        CACHE_HINT,
        read.chunks,
        read.rows.len(),
        read.decoded,
        read.bytes,
        ms(elapsed)
    ))?;
    Ok(())
}

// A timeout fails the command, not just one frame. The process then exits,
// rather than waiting to join an unresponsive reader or starting more work.
fn timed<T: Send + 'static>(
    limit: Duration,
    read: impl FnOnce() -> Result<T, Error> + Send + 'static,
) -> Result<T, Error> {
    let (send, receive) = sync_channel(1);
    let start = Instant::now();
    thread::Builder::new().spawn(move || {
        // The only receiver can already have timed out.
        let _ = send.send(read());
    })?;
    match receive.recv_timeout(limit.saturating_sub(start.elapsed())) {
        Err(RecvTimeoutError::Disconnected) => Err(Error::ReaderClosed),
        Ok(result) if start.elapsed() < limit => result,
        _ => Err(Error::Deadline),
    }
}

fn select(
    dir: &tempfile::TempDir,
    workload: Workload,
    range: Range<i64>,
    budget: u64,
) -> Result<Selected, Error> {
    let mut data = Vec::new();
    let bytes = uncached(File::open(dir.path().join(INDEX))?)?
        .take(INDEX_BYTES + 1)
        .read_to_end(&mut data)?;
    let index_bytes = u64::try_from(bytes).expect("bounded index");
    if index_bytes > INDEX_BYTES {
        return Err(Error::IndexTooLarge);
    }
    let index: Manifest = serde_json::from_slice(&data)?;
    if index.series != workload.series() || Some(&index.range) != workload.session().as_ref() {
        return Err(Error::DifferentReadback("bounded index"));
    }
    let mut remaining = budget;
    let (bytes, chunks, rows) = index.select_with(range, |i| {
        let file = uncached(File::open(chunk_path(dir.path(), i))?)?;
        if file.metadata()?.len() != index.chunks[i].bytes {
            return Err(Error::DifferentReadback("frame size"));
        }
        Ok(index.format.read_limited(file, &mut remaining)?)
    })?;
    Ok(Selected {
        rows,
        chunks,
        decoded: budget - remaining,
        bytes: index_bytes + bytes,
    })
}

// Request per-file cache avoidance only. Never flush a machine's global cache.
#[cfg(target_os = "linux")]
const CACHE_HINT: &str = "fadvise-dontneed";
#[cfg(target_os = "macos")]
const CACHE_HINT: &str = "f-nocache";
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
const CACHE_HINT: &str = "none";

fn stage(file: File, bytes: &[u8]) -> io::Result<u64> {
    let mut file = uncached(file)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    #[cfg(target_os = "linux")]
    rustix::fs::fadvise(&file, 0, None, rustix::fs::Advice::DontNeed)?;
    Ok(file.metadata()?.len())
}

fn uncached(file: File) -> io::Result<File> {
    #[cfg(target_os = "macos")]
    rustix::fs::fcntl_nocache(&file, true)?;
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::archive::{TEN_MINUTES, codec};

    #[test]
    fn both_intersecting_frames_count_against_one_budget_even_for_a_two_second_query() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        let workload = Workload::Dryer;
        let session = workload.session().unwrap();
        let boundary = session.start + TEN_MINUTES;
        let range = boundary - 1..boundary + 1;
        let index = build_index(
            workload,
            session,
            Codec::FixedLe,
            TEN_MINUTES,
            |i, interval| {
                // Later, unrelated frames are intentionally absent.
                if i >= 2 {
                    return Ok(0);
                }
                Ok(Codec::FixedLe.write(&chunk_path(path, i), &workload.samples(interval))?)
            },
        )
        .unwrap();
        std::fs::write(path.join(INDEX), serde_json::to_vec(&index).unwrap()).unwrap();
        // Two frames, 40 ticks each, power and energy, 16 bytes per record.
        let budget = 2 * 40 * 2 * 16;
        let read = select(&dir, workload, range.clone(), budget).unwrap();
        assert_eq!((read.chunks, read.decoded, read.rows.len()), (2, budget, 2));
        assert_eq!(read.rows[0].second, boundary);
        assert!(matches!(
            select(&dir, workload, range, budget - 1),
            Err(Error::Codec(codec::Error::FrameTooLarge))
        ));
    }

    #[test]
    fn the_index_must_match_the_session_and_the_selected_frame_size() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        let workload = Workload::Dryer;
        let session = workload.session().unwrap();
        let range = session.start..session.start + 1;
        let index = build_index(workload, session, Codec::FixedLe, TEN_MINUTES, |_, _| {
            Ok(99)
        })
        .unwrap();
        std::fs::write(path.join(INDEX), serde_json::to_vec(&index).unwrap()).unwrap();
        assert!(matches!(
            select(&dir, Workload::LongPrint, range.clone(), DECODED_BYTES),
            Err(Error::DifferentReadback(_))
        ));
        File::create_new(chunk_path(path, 0)).unwrap();
        assert!(matches!(
            select(&dir, workload, range, DECODED_BYTES),
            Err(Error::DifferentReadback(_))
        ));
    }

    #[test]
    fn an_oversized_index_is_refused_before_parsing() {
        let dir = tempfile::tempdir().unwrap();
        File::create_new(dir.path().join(INDEX))
            .unwrap()
            .set_len(INDEX_BYTES + 1)
            .unwrap();
        assert!(matches!(
            select(&dir, Workload::Dryer, 0..1, DECODED_BYTES),
            Err(Error::IndexTooLarge)
        ));
    }

    #[test]
    fn an_expired_deadline_never_yields_a_partial_or_late_result() {
        let (send, receive) = sync_channel(0);
        let result = timed(Duration::ZERO, move || {
            receive.recv().unwrap();
            Ok(42)
        });
        send.send(()).unwrap();
        assert!(matches!(result, Err(Error::Deadline)));
    }
}
