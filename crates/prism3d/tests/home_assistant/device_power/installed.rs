//! Exercise the same HTTP picker, assignment and card routes as an installed
//! Workshop. Only the printer database and loopback Core are fixtures.

use reqwest::{Client, Response, StatusCode};
use serde_json::Value;
use test_support::HostDatabase;
use tokio::{io::BufReader, process::Child};

use super::*;
use crate::{POWER, READINGS, SETTINGS, read_json, save_connection, startup};

#[path = "installed_alerts.rs"]
mod alerts;
#[path = "installed_safety.rs"]
mod safety;

struct Installed {
    host: HostDatabase,
    machines: common::MachinesDatabase,
    server: Child,
    peer: Peer,
    base: String,
    admin: Client,
    printer: Uuid,
}

impl Installed {
    async fn new(kind: Capability) -> Self {
        Self::start(kind, HostDatabase::start_sqlite().await).await
    }

    async fn start(kind: Capability, host: HostDatabase) -> Self {
        let machines = common::MachinesDatabase::new().await;
        let printer = printer(&machines.pool).await;
        let mut command = startup::command(host.postgres_url().unwrap_or_default(), &machines);
        if let Some(path) = host.sqlite_path() {
            command
                .env_remove("DATABASE_URL")
                .env("PRISM3D_HOST_SQLITE_PATH", path);
        }
        let mut server = command.spawn().unwrap();
        let mut output = BufReader::new(server.stdout.take().unwrap());
        let address = startup::ready_address(&mut output, &mut String::new()).await;
        let base = format!("http://{address}");
        let cookie = startup::join_binary_as_admin(&base, &host.pool).await;
        let mut headers = HeaderMap::new();
        headers.insert(COOKIE, cookie.parse().unwrap());
        let admin = Client::builder()
            .no_proxy()
            .default_headers(headers)
            .timeout(Duration::from_secs(20))
            .build()
            .unwrap();
        let peer = Peer::start(kind, "/api/websocket").await;
        peer.change(|core| core.report_on_read = true);
        Self {
            host,
            machines,
            server,
            peer,
            base,
            admin,
            printer,
        }
    }

    async fn connect(&self) {
        save_connection(
            &self.admin,
            &format!("{}{SETTINGS}", self.base),
            &self.peer.address,
            "fixture",
        )
        .await;
    }

    async fn selection(&self) -> Value {
        let discovery = read_json(&self.admin, &format!("{}{POWER}/devices", self.base)).await;
        let device = &discovery["devices"][0];
        assert_eq!(device["id"], json!(Uuid::from_u128(4)));
        assert_eq!(device["name"], "Bench plug");
        let mut roles = json!({});
        for entity in device["entities"].as_array().unwrap() {
            roles[entity["kind"].as_str().unwrap()] = entity["id"].clone();
        }
        json!({"device_id":device["id"], "device_name":device["name"],
            "source":discovery["source"],"source_id":discovery["source_id"],"entities":roles})
    }

    fn binding(&self, printer: Uuid) -> String {
        format!("{}{POWER}/{printer}", self.base)
    }

    async fn save(&self, selection: &Value) -> Value {
        let reply = self
            .admin
            .put(self.binding(self.printer))
            .json(selection)
            .send()
            .await
            .unwrap();
        assert_eq!(reply.status(), StatusCode::OK);
        reply.json().await.unwrap()
    }

    async fn card(&self, role: &str, expected: &str) -> Value {
        self.card_with(&[(role, expected)]).await
    }

    async fn card_with(&self, expected: &[(&str, &str)]) -> Value {
        timeout(Duration::from_secs(8), self.wait_for_card(expected))
            .await
            .unwrap()
    }

    async fn wait_for_card(&self, expected: &[(&str, &str)]) -> Value {
        loop {
            let snapshot = read_json(&self.admin, &format!("{}{READINGS}", self.base)).await;
            let card = &snapshot["readings"][0];
            // Activation can finish between independent role reads. Check
            // the whole requested combination in a single HTTP response.
            if expected
                .iter()
                .all(|&(role, state)| card[role]["state"] == state)
            {
                assert_eq!(card["printer_id"], json!(self.printer));
                return card.clone();
            }
            tokio::task::yield_now().await;
        }
    }

    async fn switch(&self, card: &Value) -> Response {
        self.admin
            .post(format!(
                "{}/api/home-assistant/power/{}/switch",
                self.base, self.printer
            ))
            .json(&json!({"state":"on", "revision":card["revision"]}))
            .send()
            .await
            .unwrap()
    }

    async fn detach(&self, link: &Value) -> StatusCode {
        self.admin
            .delete(self.binding(self.printer))
            .query(&[("revision", link["revision"].as_str().unwrap())])
            .send()
            .await
            .unwrap()
            .status()
    }

    fn sent(&self) -> Vec<(Target, SwitchState)> {
        self.peer.core.lock().unwrap().handoffs()
    }

    async fn remove_source(&self) -> StatusCode {
        let url = format!("{}{SETTINGS}", self.base);
        let current = read_json(&self.admin, &url).await;
        self.admin
            .delete(url)
            .query(&[("revision", current["revision"].as_str().unwrap())])
            .send()
            .await
            .unwrap()
            .status()
    }
}

#[tokio::test]
async fn the_binary_binds_and_switches_an_outlet_with_a_sqlite_host() {
    let mut w = Installed::new(Capability::Switch).await;
    let url = format!("{}{READINGS}", w.base);
    assert_eq!(read_json(&w.admin, &url).await, json!({"readings":[]}));
    assert_eq!(
        w.admin
            .get(format!("{}{POWER}/devices", w.base))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    w.connect().await;
    let selection = w.selection().await;
    assert_eq!(
        selection["entities"]["plug_state"],
        json!(Uuid::from_u128(5))
    );
    let link = w.save(&selection).await;
    let card = w.card("plug_state", "off").await;
    assert_ne!(card["revision"], link["revision"]);
    assert_eq!(w.switch(&link).await.status(), StatusCode::CONFLICT);
    assert!(w.sent().is_empty());
    assert_eq!(w.switch(&card).await.status(), StatusCode::NO_CONTENT);
    assert_eq!(w.sent(), [(target(Capability::Switch), SwitchState::On)]);
    assert_eq!(w.remove_source().await, StatusCode::CONFLICT);
    assert_eq!(w.detach(&link).await, StatusCode::NO_CONTENT);
    assert_eq!(w.remove_source().await, StatusCode::NO_CONTENT);
    assert_eq!(w.switch(&card).await.status(), StatusCode::CONFLICT);
    assert_eq!(w.sent().len(), 1);
    startup::stop(&mut w.server).await;
}

#[tokio::test]
async fn meter_only_and_group_edits_are_atomic_and_an_old_confirmation_is_not_authority() {
    let mut w = Installed::new(Capability::Power).await;
    w.connect().await;
    let meter = w.selection().await;
    let link = w.save(&meter).await;
    let card = w.card("power", "42").await;
    assert_eq!(card["power"]["unit"], "W");
    assert!(card.get("plug_state").is_none());
    assert!(card["revision"].is_null());
    assert_eq!(w.switch(&link).await.status(), StatusCode::CONFLICT);
    let readings = format!("{}{READINGS}", w.base);
    let guest = common::client();
    assert_eq!(read_json(&guest, &readings).await["readings"][0], card);
    assert_eq!(
        guest
            .get(&readings)
            .header(COOKIE, "prism3d_session=invalid")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        guest
            .get(format!("{}{POWER}/devices", w.base))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );

    w.peer.change(|core| {
        core.registry.push(json!({"device_id":Uuid::from_u128(4),"id":Uuid::from_u128(6),"entity_id":"switch.outlet"}));
        core.states.push(json!({"entity_id":"switch.outlet","state":"off","attributes":{}}));
    });
    let both = w.selection().await;
    let edit = || {
        w.admin
            .put(w.binding(w.printer))
            .query(&[("revision", link["revision"].as_str().unwrap())])
    };
    let response = edit().json(&both).send().await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let current: Value = response.json().await.unwrap();
    assert_eq!(current["entities"], both["entities"]);
    assert_eq!(
        edit().json(&meter).send().await.unwrap().status(),
        StatusCode::CONFLICT
    );
    assert_eq!(w.detach(&link).await, StatusCode::CONFLICT);
    let other = printer(&w.machines.pool).await;
    let duplicate = w
        .admin
        .put(w.binding(other))
        .json(&both)
        .send()
        .await
        .unwrap();
    assert_eq!(duplicate.status(), StatusCode::CONFLICT);
    let saved = read_json(&w.admin, &format!("{}{POWER}", w.base)).await;
    assert_eq!(saved, json!({"bindings":[current]}));
    let card = w.card_with(&[("plug_state", "off"), ("power", "42")]).await;
    assert_eq!(card["power"]["state"], "42");
    assert!(w.sent().is_empty());
    assert_eq!(w.detach(&current).await, StatusCode::NO_CONTENT);
    assert_eq!(w.switch(&card).await.status(), StatusCode::CONFLICT);
    startup::stop(&mut w.server).await;
}

#[tokio::test]
async fn legacy_links_are_dormant_and_block_replacement_until_explicit_removal() {
    let mut w = Installed::new(Capability::Switch).await;
    w.connect().await;
    let source: Uuid = sqlx::query_scalar("select source_id from home_assistant_connection")
        .fetch_one(w.host.pool.sqlite().unwrap())
        .await
        .unwrap();
    let revision = Uuid::new_v4();
    crate::machines_sql!(
        &w.machines.pool,
        sqlx::query("insert into printer_power_bindings (printer_id,revision,source_id,device_id,device_name,plug_state) values ($1,$2,$3,$4,'Old outlet','switch.outlet')")
            .bind(w.printer).bind(revision).bind(source).bind(Uuid::from_u128(4).to_string()),
        execute
    ).unwrap();
    let saved = read_json(&w.admin, &format!("{}{POWER}", w.base)).await;
    let old = &saved["bindings"][0];
    assert_eq!(old["revision"], json!(revision));
    assert_ne!(old["device_id"], json!(Uuid::from_u128(4)));
    assert_eq!(w.switch(old).await.status(), StatusCode::CONFLICT);
    assert_eq!(w.remove_source().await, StatusCode::CONFLICT);
    assert_eq!(
        read_json(&w.admin, &format!("{}{READINGS}", w.base)).await,
        json!({"readings":[]})
    );
    let selection = w.selection().await;
    let refused = w
        .admin
        .put(w.binding(w.printer))
        .json(&selection)
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status(), StatusCode::CONFLICT);
    assert_eq!(w.detach(old).await, StatusCode::NO_CONTENT);
    w.save(&selection).await;
    assert!(w.sent().is_empty());
    startup::stop(&mut w.server).await;
}

#[tokio::test]
async fn the_binary_never_replays_an_uncertain_command_and_rejects_a_changed_outlet() {
    let mut w = Installed::new(Capability::Switch).await;
    w.connect().await;
    let selection = w.selection().await;
    let link = w.save(&selection).await;
    let card = w.card("plug_state", "off").await;
    w.peer.change(|core| core.fault = Fault::LoseReply);
    assert_eq!(
        w.switch(&card).await.status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(w.switch(&card).await.status(), StatusCode::CONFLICT);
    assert_eq!(w.sent().len(), 1);
    w.peer.change(|core| core.fault = Fault::Healthy);
    save_connection(
        &w.admin,
        &format!("{}{SETTINGS}", w.base),
        &w.peer.address,
        "fixture",
    )
    .await;
    let refreshed = w.card("plug_state", "off").await;
    assert_ne!(card["revision"], refreshed["revision"]);
    assert_eq!(w.switch(&card).await.status(), StatusCode::CONFLICT);
    w.peer.change(|core| core.fault = Fault::ChangeOwner);
    assert_eq!(w.switch(&refreshed).await.status(), StatusCode::CONFLICT);
    assert_eq!(w.sent().len(), 1);
    w.peer.change(|core| core.fault = Fault::Disconnect);
    assert_eq!(w.detach(&link).await, StatusCode::NO_CONTENT);
    startup::stop(&mut w.server).await;
}

#[tokio::test]
async fn stale_discovery_and_revoked_admin_cannot_reconfigure_or_send_on_postgres() {
    let mut w = Installed::start(Capability::Switch, HostDatabase::start_postgres().await).await;
    w.connect().await;
    let old = w.selection().await;
    w.connect().await;
    let bind = |selection: &Value| w.admin.put(w.binding(w.printer)).json(selection).send();
    let refused = bind(&old).await.unwrap();
    assert_eq!(refused.status(), StatusCode::CONFLICT);
    assert_eq!(
        refused.json::<Value>().await.unwrap()["code"],
        "home_assistant_source_changed"
    );
    let mut selection = w.selection().await;
    selection["entities"] = json!({});
    assert_eq!(
        bind(&selection).await.unwrap().status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    let link = w.save(&w.selection().await).await;
    let card = w.card("plug_state", "off").await;
    sqlx::query("update profiles set access_version=access_version+1")
        .execute(w.host.pool.postgres().unwrap())
        .await
        .unwrap();
    assert_eq!(w.switch(&card).await.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(w.detach(&link).await, StatusCode::UNAUTHORIZED);
    assert!(w.sent().is_empty());
    startup::stop(&mut w.server).await;
}

#[tokio::test]
async fn a_timed_out_command_never_sends_again_on_reconnect() {
    let mut w = Installed::new(Capability::Switch).await;
    w.connect().await;
    w.save(&w.selection().await).await;
    let card = w.card("plug_state", "off").await;
    let pause = w.peer.pause("call_service");
    assert_eq!(
        w.switch(&card).await.status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    pause.resume.notify_one();
    assert_eq!(w.sent().len(), 1);
    w.peer.change(|core| {
        core.wait_at = None;
        core.states[0]["state"] = json!("on");
    });
    w.connect().await;
    w.card("plug_state", "on").await;
    assert_eq!(w.sent().len(), 1);
    startup::stop(&mut w.server).await;
}
