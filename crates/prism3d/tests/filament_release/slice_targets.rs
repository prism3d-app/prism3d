//! Exercise the shipped Machines listener without starting a printer session.
use super::*;
use std::os::unix::fs::PermissionsExt;
use uuid::Uuid;

async fn wait_for_socket(socket: &Path, child: &mut Child, request: reqwest::RequestBuilder) {
    tokio::time::timeout(Duration::from_secs(15), async {
        while request.try_clone().unwrap().send().await.is_err() {
            assert!(child.try_wait().unwrap().is_none());
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        std::fs::metadata(socket).unwrap().permissions().mode() & 0o777,
        0o600
    );
}

#[tokio::test]
async fn only_the_private_socket_serves_targets_and_rebinds_after_restart() {
    let folder = tempfile::tempdir_in(".").unwrap();
    let directory = Path::new(folder.path().file_name().unwrap()).join("private");
    let socket = directory.join("targets.sock");
    let machines = MachinesDatabase::empty().await;
    let reserve = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = reserve.local_addr().unwrap();
    let mut command = standalone_machines_command(folder.path());
    machines.configure(&mut command);
    command
        .env("PRISM3D_BIND", addr.to_string())
        .env("PRISM3D_SLICE_TARGET_DIR", "private");
    let public = Client::builder().no_proxy().build().unwrap();
    let private = Client::builder()
        .no_proxy()
        .unix_socket(socket.clone())
        .build()
        .unwrap();
    let health = format!("http://{addr}/health");
    let id = Uuid::new_v4();
    let path = format!("/v1/slice-target/{id}");
    let selection = serde_json::json!({"maker":"other","model":"snapmaker-u1"});
    let check = || {
        private
            .post(format!("http://localhost{path}"))
            .json(&selection)
    };
    drop(reserve);
    let mut disabled = command.env("PRISM3D_SLICER", "disabled").spawn().unwrap();
    wait_ready(&public, &mut disabled, &health).await;
    assert!(!socket.exists());
    stop(&mut disabled).await;

    for _ in 0..2 {
        let mut child = command.env("PRISM3D_SLICER", "enabled").spawn().unwrap();
        wait_ready(&public, &mut child, &health).await;
        if !directory.exists() {
            std::fs::create_dir(&directory).unwrap();
            std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        wait_for_socket(&socket, &mut child, check()).await;
        assert_eq!(
            check().send().await.unwrap().status(),
            StatusCode::NOT_FOUND
        );
        let pool = &machines.pool;
        crate::machines_sql!(pool, sqlx::query(
            "insert into printers (id, name, model, address) values ($1, 'Fixture', 'snapmaker-u1', 'fixture')"
        ).bind(id), execute).unwrap();
        assert_eq!(
            check().send().await.unwrap().status(),
            StatusCode::NO_CONTENT
        );
        let denied = public
            .post(format!("http://{addr}{path}"))
            .json(&selection)
            .send()
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::NOT_FOUND);
        let leaked = private
            .get("http://localhost/api/printers")
            .send()
            .await
            .unwrap();
        assert_eq!(leaked.status(), StatusCode::NOT_FOUND);
        crate::machines_sql!(
            pool,
            sqlx::query("delete from printers where id = $1").bind(id),
            execute
        )
        .unwrap();
        assert_eq!(
            check().send().await.unwrap().status(),
            StatusCode::NOT_FOUND
        );
        stop(&mut child).await;
        assert!(check().send().await.is_err());
    }
}
