use std::{io, path::Path, time::Duration};

use super::ProbeError;
use nix::sys::statfs::{TMPFS_MAGIC, statfs};
use prism3d_contracts::slicer_v2::{Failure, KernelVersion, Unavailable};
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
            // Two CPUs for the full wall-clock window. CPU time is summed
            // across threads, not measured separately for each core.
            cpu: Duration::from_secs(3600),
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

const ACCOUNTING: Failure = Failure::Unavailable(Unavailable::Isolation);
const CGROUP: &str = "/sys/fs/cgroup";

async fn accounting(path: impl AsRef<Path>) -> Result<String, Failure> {
    tokio::fs::read_to_string(path).await.or(Err(ACCOUNTING))
}

impl Memory {
    pub async fn probe() -> Result<(), ProbeError> {
        // Root counters in a host cgroup namespace describe the host, not
        // Projects. Only trust the private v2 view supplied by the package.
        let membership = accounting("/proc/self/cgroup")
            .await
            .or(Err(ProbeError::MemoryAccounting))?;
        Self::probe_at(&membership, Path::new(CGROUP)).await
    }

    async fn probe_at(membership: &str, path: &Path) -> Result<(), ProbeError> {
        if !membership.lines().any(|line| line == "0::/") {
            return Err(ProbeError::MemoryAccounting);
        }
        Self::read_at(path)
            .await
            .map(drop)
            .or(Err(ProbeError::MemoryAccounting))
    }

    pub async fn read() -> Result<Self, Failure> {
        Self::read_at(Path::new(CGROUP)).await
    }

    async fn read_at(path: &Path) -> Result<Self, Failure> {
        let meminfo = accounting("/proc/meminfo").await?;
        let free = kibibytes(&meminfo, "MemAvailable:").or(Err(ACCOUNTING))?;
        let total = match accounting(path.join("memory.max")).await?.trim() {
            "max" => u64::MAX,
            value => value.parse().or(Err(ACCOUNTING))?,
        };
        let current = accounting(path.join("memory.current"))
            .await?
            .trim()
            .parse::<u64>()
            .or(Err(ACCOUNTING))?;
        let stats = accounting(path.join("memory.stat")).await?;
        // Either list can hold reclaimable cache. Neither counts tmpfs/shmem.
        // The counters and memory.current are not an atomic snapshot.
        let counter = |field: &str| {
            stats
                .lines()
                .find_map(|line| line.strip_prefix(field))
                .and_then(|bytes| bytes.parse::<u64>().ok())
                .ok_or(ACCOUNTING)
        };
        let cached = counter("inactive_file ")?.saturating_add(counter("active_file ")?);
        let used = current.saturating_sub(cached);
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

pub(super) async fn monitor(pid: u32, limits: Limits) -> Result<Option<()>, Failure> {
    let resident = peak(tokio::fs::read_to_string(format!("/proc/{pid}/status")).await)?;
    let Memory { free, used, total } = Memory::read().await?;
    check_memory(resident, limits, free.min(total.saturating_sub(used)))
}

fn peak(status: io::Result<String>) -> Result<Option<u64>, Failure> {
    // Linux drops the memory fields while tearing down the address space,
    // before wait can necessarily observe the child's exit.
    let status = match status {
        Ok(status) => status,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(Failure::Memory),
    };
    const FIELD: &str = "VmHWM:";
    if status.lines().any(|line| line.starts_with(FIELD)) {
        kibibytes(&status, FIELD).map(Some)
    } else {
        Ok(None)
    }
}

fn check_memory(
    resident: Option<u64>,
    limits: Limits,
    headroom: u64,
) -> Result<Option<()>, Failure> {
    if headroom < OWNER_RESERVE || resident.is_some_and(|bytes| bytes > limits.resident) {
        return Err(Failure::Memory);
    }
    Ok(resident.map(drop))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn probe_requires_local_readable_v2_counters_even_without_a_limit() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let probe = || Memory::probe_at("0::/\n", root);
        let unavailable = Err(ProbeError::MemoryAccounting);
        assert_eq!(probe().await, unavailable);
        tokio::fs::write(root.join("memory.max"), "max\n")
            .await
            .unwrap();
        tokio::fs::write(root.join("memory.current"), "100")
            .await
            .unwrap();
        let stats = root.join("memory.stat");
        tokio::fs::create_dir(&stats).await.unwrap();
        assert_eq!(probe().await, unavailable);
        tokio::fs::remove_dir(&stats).await.unwrap();
        tokio::fs::write(&stats, "inactive_file 110\n")
            .await
            .unwrap();
        assert_eq!(probe().await, unavailable);
        tokio::fs::write(&stats, "active_file 50\n").await.unwrap();
        assert_eq!(probe().await, unavailable);
        tokio::fs::write(&stats, "active_file 90\ninactive_file 20\n")
            .await
            .unwrap();
        assert_eq!(probe().await, Ok(()));
        assert_eq!(
            Memory::probe_at("0::/system.slice/service", root).await,
            unavailable
        );
        assert_eq!(Memory::probe_at("2:memory:/", root).await, unavailable);
        let memory = Memory::read_at(root).await.unwrap();
        assert_eq!((memory.used, memory.total), (0, u64::MAX));
        tokio::fs::write(&stats, "inactive_anon 25\n")
            .await
            .unwrap();
        assert_eq!(probe().await, unavailable);
        tokio::fs::write(&stats, "inactive_file 50\nactive_file 0\n")
            .await
            .unwrap();
        tokio::fs::write(root.join("memory.current"), "max")
            .await
            .unwrap();
        assert_eq!(probe().await, unavailable);
    }

    #[tokio::test]
    async fn reclaimable_file_cache_is_not_charged_to_the_plate_but_shmem_is() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        tokio::fs::write(root.join("memory.max"), "4294967296")
            .await
            .unwrap();
        tokio::fs::write(root.join("memory.current"), "4194304000")
            .await
            .unwrap();
        tokio::fs::write(
            root.join("memory.stat"),
            "file 4194304000\nshmem 524288000\ninactive_file 524288000\nactive_file 3145728000\n",
        )
        .await
        .unwrap();
        let memory = Memory::read_at(root).await.unwrap();
        assert_eq!(memory.used, 500 * MIB);
        assert_eq!(memory.total - memory.used, 3596 * MIB);
        let memory = Memory {
            free: 4096 * MIB,
            ..memory
        };
        let limits = memory.reserve(Limits::new(1024).unwrap()).unwrap();
        assert_eq!(limits.address_space, 1548 * MIB);
    }

    #[test]
    fn the_smaller_of_node_and_container_capacity_keeps_room_for_workspace_and_scratch() {
        let limits = Limits::new(1024).unwrap();
        assert_eq!(limits.cpu, Duration::from_secs(3600));
        assert_eq!(limits.wall, Duration::from_secs(1800));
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
        let low = Memory {
            free: 2048 * MIB,
            ..small
        };
        assert_eq!(limits.minimum_free_mib(), 2816);
        assert!(matches!(low.reserve(limits), Err(Failure::Memory)));
    }

    #[test]
    fn a_measured_resident_overrun_fails_even_with_owner_headroom() {
        let limits = Limits::new(256).unwrap();
        assert_eq!(
            check_memory(Some(limits.resident), limits, OWNER_RESERVE),
            Ok(Some(()))
        );
        assert_eq!(
            check_memory(Some(limits.resident + 1), limits, OWNER_RESERVE),
            Err(Failure::Memory)
        );
    }

    #[test]
    fn low_headroom_fails_with_or_without_a_resident_sample() {
        let limits = Limits::new(256).unwrap();
        for sample in [None, Some(MIB)] {
            assert_eq!(
                check_memory(sample, limits, OWNER_RESERVE - 1),
                Err(Failure::Memory)
            );
        }
    }

    #[test]
    fn an_absent_peak_is_not_a_measured_overrun() {
        let limits = Limits::new(256).unwrap();
        assert_eq!(peak(Ok("State:\tZ (zombie)\n".into())), Ok(None));
        assert_eq!(peak(Ok("VmHWM:\t348 kB\n".into())), Ok(Some(348 * 1024)));
        assert_eq!(peak(Ok("VmHWM:\tmissing\n".into())), Err(Failure::Memory));
        assert_eq!(check_memory(None, limits, OWNER_RESERVE), Ok(None));
    }

    #[test]
    fn only_a_missing_proc_file_can_race_with_exit() {
        assert_eq!(peak(Err(io::ErrorKind::NotFound.into())), Ok(None));
        assert_eq!(
            peak(Err(io::ErrorKind::PermissionDenied.into())),
            Err(Failure::Memory)
        );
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
