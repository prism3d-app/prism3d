use std::{path::Path, time::Duration};

use nix::sys::statfs::{TMPFS_MAGIC, statfs};
use prism3d_contracts::slicer_v1::{Failure, KernelVersion, Unavailable};
use serde::{Deserialize, Serialize};

const MIB: u64 = 1024 * 1024;
// Leave the owner, storage transfers, thread stacks and SQL pools room to
// operate, in addition to the *entire* tmpfs and the CLI address space.
const OWNER_RESERVE: u64 = 1024 * MIB;
// Leave enough space for the loader and a small model at the lower end.
const MINIMUM_PROCESS: u64 = 768 * MIB;

#[derive(Clone, Copy, Serialize, Deserialize)]
pub(super) struct Limits {
    pub address_space: u64,
    pub resident: u64,
    pub scratch: u64,
    pub file_bytes: u64,
    pub cpu: Duration,
    pub wall: Duration,
}

impl Limits {
    pub const fn minimum_free_mib(self) -> u64 {
        (MINIMUM_PROCESS + OWNER_RESERVE + self.scratch) / MIB
    }

    pub fn new(scratch_mib: u32) -> Result<Self, Failure> {
        if !(256..=4096).contains(&scratch_mib) {
            return Err(Failure::Unavailable(Unavailable::Scratch));
        }
        let scratch = u64::from(scratch_mib) * MIB;
        // The three-plate calibration job took 2 GiB resident. Allocator
        // arenas and thread stacks reserve more virtual than resident memory.
        Ok(Self {
            address_space: 8192 * MIB,
            resident: 3072 * MIB,
            scratch,
            file_bytes: scratch / 2,
            cpu: Duration::from_secs(900),
            wall: Duration::from_secs(1800),
        })
    }
}

pub(super) fn check_scratch(path: &Path, limits: Limits) -> Result<(), Failure> {
    let error = Failure::Unavailable(Unavailable::Scratch);
    let stats = statfs(path).or(Err(error))?;
    let block = u64::try_from(stats.block_size()).or(Err(error))?;
    if stats.filesystem_type() != TMPFS_MAGIC
        || block.checked_mul(stats.blocks()) != Some(limits.scratch)
    {
        return Err(error);
    }
    if exhausted(stats.blocks_available(), stats.files_free()) {
        return Err(Failure::DiskFull);
    }
    Ok(())
}

pub(super) fn full(path: &Path) -> bool {
    statfs(path).is_ok_and(|stats| exhausted(stats.blocks_available(), stats.files_free()))
}

fn exhausted(blocks: u64, files: u64) -> bool {
    blocks == 0 || files == 0
}

/// Never infer support from the distro. This is context for a failed probe.
pub(super) fn landlock_reason() -> Unavailable {
    let release = std::fs::read_to_string("/proc/sys/kernel/osrelease").unwrap_or_default();
    kernel(&release)
}

fn kernel(release: &str) -> Unavailable {
    let mut parts = release.trim().split('.').map(|s| s.parse().ok());
    match (parts.next(), parts.next()) {
        (Some(Some(major)), Some(Some(minor))) => Unavailable::Landlock {
            kernel: KernelVersion { major, minor },
        },
        _ => Unavailable::Isolation,
    }
}

pub(super) struct Memory {
    free: u64,
    used: u64,
    total: u64,
}

fn kibibytes(text: &str, field: &str) -> Result<u64, Failure> {
    text.lines()
        .find_map(|s| s.strip_prefix(field))
        .and_then(|s| s.split_whitespace().next())
        .and_then(|s| s.parse::<u64>().ok())
        .and_then(|value| value.checked_mul(1024))
        .ok_or(Failure::Memory)
}

async fn metric(name: &str) -> Result<u64, Failure> {
    let value = tokio::fs::read_to_string(name)
        .await
        .or(Err(Failure::Memory))?;
    match value.trim() {
        "max" => Ok(u64::MAX),
        number => number.parse().or(Err(Failure::Memory)),
    }
}

impl Memory {
    pub async fn read() -> Result<Self, Failure> {
        let meminfo = tokio::fs::read_to_string("/proc/meminfo")
            .await
            .or(Err(Failure::Memory))?;
        let free = kibibytes(&meminfo, "MemAvailable:")?;
        let total = metric("/sys/fs/cgroup/memory.max").await?;
        let used = metric("/sys/fs/cgroup/memory.current").await?;
        Ok(Self { free, total, used })
    }

    pub fn reserve(&self, mut limits: Limits) -> Result<Limits, Failure> {
        // Reserve the entire scratch mount even if only a small part is in
        // use now. The address space cap must not overcommit the shared group.
        let available = self
            .free
            .min(self.total.saturating_sub(self.used))
            .saturating_sub(OWNER_RESERVE)
            .saturating_sub(limits.scratch);
        let address = available.min(limits.address_space);
        if address < MINIMUM_PROCESS {
            return Err(Failure::Memory);
        }
        limits.address_space = address;
        limits.resident = limits.resident.min(address - address / 4);
        Ok(limits)
    }
}

pub(super) async fn monitor(pid: u32, limits: Limits) -> Result<(), Failure> {
    let status = tokio::fs::read_to_string(format!("/proc/{pid}/status"))
        .await
        .or(Err(Failure::Memory))?;
    let resident = kibibytes(&status, "VmHWM:")?;
    let Memory { free, used, total } = Memory::read().await?;
    check_memory(resident, limits, free.min(total.saturating_sub(used)))
}

fn check_memory(resident: u64, limits: Limits, headroom: u64) -> Result<(), Failure> {
    if resident > limits.resident || headroom < OWNER_RESERVE {
        return Err(Failure::Memory);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_smaller_of_node_and_container_capacity_keeps_room_for_workspace_and_scratch() {
        let limits = Limits::new(1024).unwrap();
        let roomy = Memory {
            free: 16 * 1024 * MIB,
            total: 16 * 1024 * MIB,
            used: 500 * MIB,
        };
        let allowed = roomy.reserve(limits).unwrap();
        assert_eq!(allowed.address_space, 8 * 1024 * MIB);
        assert_eq!(allowed.resident, 3 * 1024 * MIB);
        let small = Memory {
            total: 3584 * MIB,
            used: 512 * MIB,
            ..roomy
        };
        let allowed = small.reserve(limits).unwrap();
        assert_eq!(allowed.address_space, 1024 * MIB);
        assert_eq!(allowed.resident, 768 * MIB);
        assert_eq!(check_memory(700 * MIB, allowed, 1024 * MIB), Ok(()));
        assert_eq!(
            check_memory(700 * MIB, allowed, 900 * MIB),
            Err(Failure::Memory)
        );
        assert_eq!(
            check_memory(769 * MIB, allowed, 1024 * MIB),
            Err(Failure::Memory)
        );
        let low = Memory {
            free: 2048 * MIB,
            ..small
        };
        assert_eq!(limits.minimum_free_mib(), 2816);
        assert!(matches!(low.reserve(limits), Err(Failure::Memory)));
        assert!(matches!(
            kibibytes("VmHWM: unavailable", "VmHWM:"),
            Err(Failure::Memory)
        ));
    }

    #[test]
    fn report_the_actual_kernel_and_both_kinds_of_disk_exhaustion() {
        assert_eq!(
            kernel("6.1.0-amd64"),
            Unavailable::Landlock {
                kernel: KernelVersion { major: 6, minor: 1 }
            }
        );
        assert_eq!(kernel("invalid"), Unavailable::Isolation);
        assert!(exhausted(0, 10));
        assert!(exhausted(10, 0));
    }
}
