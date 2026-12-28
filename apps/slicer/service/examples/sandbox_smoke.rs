//! Run only inside a disposable Linux container with the test mount and
//! memory ceiling in docs/development/slicer-jobs.md.

#[cfg(target_os = "linux")]
fn main() {
    if let Some(mode) = std::env::args().nth(1) {
        smoke::tool(&mode);
        return;
    }
    let root = smoke::prepare();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(smoke::run(root.path()));
}

#[cfg(not(target_os = "linux"))]
fn main() -> std::process::ExitCode {
    std::process::ExitCode::FAILURE
}

#[cfg(target_os = "linux")]
mod smoke {
    use std::{
        fs,
        io::{Read, Write},
        net::{SocketAddr, TcpListener, TcpStream},
        os::unix::fs::PermissionsExt,
        path::Path,
        time::Duration,
    };

    use prism3d_contracts::slicer_v2::Failure;
    use slicer_service::sandbox::{Sandbox, Tool};
    use tokio::{
        process::Command,
        time::{sleep, timeout},
    };

    const MIB: usize = 1024 * 1024;

    // This executable doubles as the controlled tool. Never create more than
    // a bounded amount of test data, even if an expected limit is missing.
    pub fn tool(mode: &str) {
        assert_eq!(
            std::env::current_dir().unwrap().parent(),
            Some(Path::new("/run/slicer"))
        );
        match mode {
            "threads" => {
                use nix::sys::resource::{Resource, getrlimit};
                assert_eq!(getrlimit(Resource::RLIMIT_CPU).unwrap(), (3600, 3601));
                assert_eq!(getrlimit(Resource::RLIMIT_NPROC).unwrap(), (1024, 1024));
                std::thread::spawn(|| fs::write("proof", b"worker thread"))
                    .join()
                    .unwrap()
                    .unwrap();
            }
            "memory" => exhaust_memory(),
            "disk" => exhaust_scratch(),
            _ => std::process::exit(3),
        }
    }

    fn exhaust_memory() {
        let mut memory = Vec::new();
        for _ in 0..64 {
            memory.push(vec![1_u8; 16 * MIB]);
            std::hint::black_box(&memory);
            std::thread::sleep(Duration::from_millis(20));
        }
        std::process::exit(2);
    }

    fn exhaust_scratch() {
        for n in 0..3 {
            if fs::write(format!("output{n}"), vec![1_u8; 100 * MIB]).is_err() {
                std::process::exit(1);
            }
        }
    }

    fn library(address: SocketAddr) -> bool {
        let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_secs(1)) else {
            return false;
        };
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        stream.write_all(b"GET /api/projects/library HTTP/1.0\r\nHost: localhost\r\nX-Prism3D-Profile: 00000000-0000-4000-8000-000000000001\r\nConnection: close\r\n\r\n").unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        let (headers, data) = response.split_once("\r\n\r\n").unwrap();
        assert_eq!(headers.split_ascii_whitespace().nth(1), Some("200"));
        let result = serde_json::from_str::<serde_json::Value>(data).unwrap();
        assert_eq!(result["projects"], serde_json::json!([]));
        true
    }

    async fn run_tool(
        sandbox: &Sandbox,
        input: &Path,
        mode: &str,
        address: SocketAddr,
    ) -> Option<Failure> {
        let args = [mode.into()];
        let attempt = sandbox.run(input.to_owned(), &args);
        tokio::pin!(attempt);
        if mode == "memory" {
            tokio::select! {
                ()=sleep(Duration::from_millis(200))=>assert!(library(address)),
                _=&mut attempt=>panic!("controlled allocation ended before the Library check"),
            }
        }
        attempt.await.err()
    }

    pub fn prepare() -> tempfile::TempDir {
        let scratch = Path::new("/run/slicer");
        assert_eq!(
            fs::read_to_string("/sys/fs/cgroup/memory.max")
                .unwrap()
                .trim(),
            "2684354560"
        );
        assert_eq!(fs::read_dir(scratch).unwrap().count(), 0);
        let root = tempfile::tempdir().unwrap();
        fs::set_permissions(root.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let library_dir = root.path().join("library");
        fs::create_dir(&library_dir).unwrap();
        fs::set_permissions(&library_dir, fs::Permissions::from_mode(0o700)).unwrap();
        let input = root.path().join("input");
        fs::write(&input, b"selected").unwrap();
        fill_file_cache(root.path());
        root
    }

    fn fill_file_cache(root: &Path) {
        // Only the disposable container's overlay. Leave less than the
        // 1 GiB monitor threshold if reclaimable pages were charged as RSS.
        let mut cache = fs::File::create(root.join("cached")).unwrap();
        let block = vec![1_u8; MIB];
        for _ in 0..1664 {
            cache.write_all(&block).unwrap();
        }
        cache.sync_all().unwrap();
        let stats = fs::read_to_string("/sys/fs/cgroup/memory.stat").unwrap();
        let inactive = stats
            .lines()
            .find_map(|line| line.strip_prefix("inactive_file "))
            .unwrap()
            .parse::<usize>()
            .unwrap();
        assert!(
            inactive > 1536 * MIB,
            "not enough inactive file data to exercise the working-set calculation"
        );
    }

    async fn busy_uid(sandbox: &Sandbox, input: &Path) {
        use std::{sync::mpsc, thread};
        // The caller and the tool have the same non-root real UID. Each
        // receiver remains alive until the test releases its sender.
        let mut waiting = Vec::new();
        for _ in 0..160 {
            let (send, receive) = mpsc::channel::<()>();
            let worker = thread::spawn(move || receive.recv());
            waiting.push((send, worker));
        }
        let output = sandbox
            .run(input.to_owned(), &["threads".into()])
            .await
            .unwrap();
        let mut file = output.open(std::ffi::OsStr::new("proof")).await.unwrap();
        let mut bytes = Vec::new();
        tokio::io::AsyncReadExt::read_to_end(&mut file, &mut bytes)
            .await
            .unwrap();
        assert_eq!(bytes, b"worker thread");
        for (send, worker) in waiting {
            send.send(()).unwrap();
            worker.join().unwrap().unwrap();
        }
    }

    pub async fn run(root: &Path) {
        let scratch = Path::new("/run/slicer");
        let input = root.join("input");
        let address = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap();
        let executable = std::env::current_exe().unwrap();
        let bin = executable.parent().unwrap();
        let mut owner = Command::new(bin.join("project-service"))
            .env_clear()
            .env("PROJECT_BIND", address.to_string())
            .env("PROJECT_STORAGE_DATA_DIR", root)
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        timeout(Duration::from_secs(60), async {
            while !library(address) {
                assert!(
                    owner.try_wait().unwrap().is_none(),
                    "Projects stopped during startup"
                );
                sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap();
        #[cfg(target_arch = "x86_64")]
        let (runtime, loader) = ("/lib/x86_64-linux-gnu", "/lib64/ld-linux-x86-64.so.2");
        #[cfg(target_arch = "aarch64")]
        let (runtime, loader) = ("/lib/aarch64-linux-gnu", "/lib/ld-linux-aarch64.so.1");
        let tool = Tool {
            executable: std::env::current_exe().unwrap(),
            runtime: runtime.into(),
            loader: loader.into(),
        };
        let sandbox = Sandbox::probe(bin.join("slicer-launch"), tool, scratch.into(), 256)
            .await
            .unwrap();
        assert_eq!(sandbox.minimum_free_mib(), 2048);
        busy_uid(&sandbox, &input).await;
        for (mode, expected) in [("disk", Failure::DiskFull), ("memory", Failure::Memory)] {
            let failure = timeout(
                Duration::from_secs(10),
                run_tool(&sandbox, &input, mode, address),
            )
            .await
            .unwrap();
            assert_eq!(failure, Some(expected));
            assert_eq!(fs::read_dir(scratch).unwrap().count(), 0);
            assert!(owner.try_wait().unwrap().is_none());
            assert!(library(address));
        }
        owner.kill().await.unwrap();
    }
}
