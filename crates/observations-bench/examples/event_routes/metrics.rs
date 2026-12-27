//! Logical bytes (including open WAL files), elapsed time and Linux process counters.

use std::fs;
use std::io;
use std::path::Path;
use std::time::Duration;

pub(super) fn bytes(dir: &Path) -> io::Result<u64> {
    let mut size = 0;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            size += bytes(&entry.path())?;
        } else {
            size += entry.metadata()?.len();
        }
    }
    Ok(size)
}

pub(super) fn latency(name: &str, samples: &mut [Duration]) {
    samples.sort_unstable();
    for percentile in [50, 95, 99] {
        let rank = (percentile * samples.len()).div_ceil(100);
        println!(
            "{name},n={},p{percentile}_ns={}",
            samples.len(),
            samples[rank - 1].as_nanos()
        );
    }
}

pub(super) fn resources(stage: &str, broker: Option<u32>) -> io::Result<()> {
    if cfg!(target_os = "linux") {
        process(stage, "rust", std::process::id())?;
        if let Some(pid) = broker {
            process(stage, "broker", pid)?;
        }
    }
    Ok(())
}

fn process(stage: &str, role: &str, pid: u32) -> io::Result<()> {
    let status = fs::read_to_string(format!("/proc/{pid}/status"))?;
    let stat = fs::read_to_string(format!("/proc/{pid}/stat"))?;
    let missing = || io::Error::from(io::ErrorKind::InvalidData);
    let memory = |key| {
        status
            .lines()
            .find_map(|s| s.strip_prefix(key))
            .ok_or_else(missing)
    };
    // Fields 14 and 15; field 2 (comm) can itself contain spaces.
    let mut fields = stat
        .rsplit_once(')')
        .ok_or_else(missing)?
        .1
        .split_whitespace();
    let user = fields.nth(11).ok_or_else(missing)?;
    let system = fields.next().ok_or_else(missing)?;
    println!(
        "{stage},{role},rss={},peak={},user_ticks={user},system_ticks={system}",
        memory("VmRSS:")?.trim(),
        memory("VmHWM:")?.trim()
    );
    Ok(())
}
