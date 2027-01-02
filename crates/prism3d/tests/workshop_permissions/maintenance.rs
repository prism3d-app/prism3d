use super::*;

struct Editor<'a> {
    app: &'a common::App,
    cookie: &'a str,
    profile: Uuid,
    version: i64,
}

impl<'a> Editor<'a> {
    async fn open(app: &'a common::App, cookie: &'a str) -> Self {
        let access = preview(app, cookie, StatusCode::OK).await;
        Self {
            app,
            cookie,
            profile: id(&access),
            version: access["version"].as_i64().unwrap(),
        }
    }

    fn request(&self, method: Method, suffix: &str) -> reqwest::RequestBuilder {
        common::client()
            .request(method, format!("{}/api/printers/{suffix}", self.app.url))
            .headers(headers(self.cookie))
            .header(
                "X-Prism3D-If-Maintenance-Access",
                format!("{}:{}", self.profile, self.version),
            )
    }

    async fn list(&self) -> Value {
        let response = self
            .request(Method::GET, "maintenance")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        response.json().await.unwrap()
    }

    async fn change(&self, method: Method, path: &str, work: &str) -> StatusCode {
        let request = self.request(method.clone(), path);
        let request = if method == Method::DELETE {
            request
        } else {
            request.json(&json!({"work":work,"performed_on":"2024-11-30"}))
        };
        request.send().await.unwrap().status()
    }
}

#[tokio::test]
async fn scoped_users_only_read_and_write_their_assigned_printer_logs() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let (_, mut key, user) = grace_joins(&app, &ada).await;
    let allowed = registered_printer(&db.pool).await;
    let denied = registered_printer(&db.pool).await;
    let user: Uuid = user.parse().unwrap();
    permissions::change(
        &app.host,
        &headers(&ada),
        user,
        0,
        Grant::User(Some(vec![allowed])),
    )
    .await
    .unwrap();
    let cookie = login(&app, &mut key).await;
    let editor = Editor::open(&app, &cookie).await;
    let admin = Editor::open(&app, &ada).await;
    let denied_path = format!("{denied}/maintenance");
    let allowed_path = format!("{allowed}/maintenance");
    assert_eq!(
        admin.change(Method::POST, &denied_path, "Hidden").await,
        201
    );
    assert_eq!(
        editor.change(Method::POST, &denied_path, "Denied").await,
        403
    );
    assert_eq!(
        editor.change(Method::POST, &allowed_path, "Allowed").await,
        201
    );
    let log = editor.list().await;
    let printers = log["printers"].as_array().unwrap();
    assert_eq!(
        printers
            .iter()
            .map(|printer| printer["id"].clone())
            .collect::<Vec<_>>(),
        [json!(allowed)]
    );
    let entries = log["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["author_id"], json!(user));
    assert_eq!(entries[0]["work"], "Allowed");
    let hidden = admin.list().await;
    let hidden = hidden["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["printer_id"] == json!(denied))
        .unwrap();
    let id = hidden["id"].as_str().unwrap();
    assert_eq!(
        editor
            .change(Method::DELETE, &format!("{denied_path}/{id}"), "")
            .await,
        403
    );
    assert_eq!(
        editor
            .change(
                Method::PUT,
                &format!("{allowed_path}/{id}"),
                "Wrong printer"
            )
            .await,
        404
    );
}

#[tokio::test]
async fn an_empty_printer_grant_revokes_an_open_maintenance_session() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let (cookie, mut key, _) = grace_joins(&app, &ada).await;
    let editor = Editor::open(&app, &cookie).await;
    let printer = registered_printer(&db.pool).await;
    let path = format!("{printer}/maintenance");
    assert_eq!(editor.change(Method::POST, &path, "Allowed").await, 201);
    permissions::change(
        &app.host,
        &headers(&ada),
        editor.profile,
        0,
        Grant::User(Some(vec![])),
    )
    .await
    .unwrap();
    assert_eq!(
        editor.change(Method::POST, &path, "Revoked session").await,
        401
    );
    let cookie = login(&app, &mut key).await;
    let editor = Editor::open(&app, &cookie).await;
    let empty = editor.list().await;
    assert_eq!(empty["printers"], json!([]));
    assert_eq!(empty["entries"], json!([]));
    assert_eq!(empty["tasks"], json!([]));
    assert_eq!(
        editor.change(Method::POST, &path, "Revoked printer").await,
        403
    );
}

#[tokio::test]
async fn correcting_an_entry_preserves_its_author_and_only_admins_can_change_anothers() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let (grace, _, _) = grace_joins(&app, &ada).await;
    let user = Editor::open(&app, &grace).await;
    let admin = Editor::open(&app, &ada).await;
    let printer = registered_printer(&db.pool).await;
    let path = format!("{printer}/maintenance");
    assert_eq!(admin.change(Method::POST, &path, "Admin record").await, 201);
    let log = user.list().await;
    let entry = &log["entries"][0];
    let admin_record = format!("{path}/{}", entry["id"].as_str().unwrap());
    assert_eq!(entry["can_correct"], false);
    assert_eq!(
        user.change(Method::PUT, &admin_record, "Not permitted")
            .await,
        403
    );
    assert_eq!(user.change(Method::DELETE, &admin_record, "").await, 403);

    assert_eq!(user.change(Method::POST, &path, "User record").await, 201);
    let log = user.list().await;
    let own = log["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["author_id"] == json!(user.profile))
        .unwrap();
    let own_id = own["id"].as_str().unwrap();
    let own_path = format!("{path}/{own_id}");
    assert_eq!(own["can_correct"], true);
    assert_eq!(
        user.change(Method::PUT, &own_path, "User correction").await,
        204
    );
    assert_eq!(
        admin
            .change(Method::PUT, &own_path, "Admin correction")
            .await,
        204
    );
    let log = user.list().await;
    let corrected = log["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["id"] == own_id)
        .unwrap();
    assert_eq!(corrected["work"], "Admin correction");
    assert_eq!(corrected["author_id"], json!(user.profile));
    assert_eq!(corrected["logged_at"], own["logged_at"]);
    assert_eq!(user.change(Method::DELETE, &own_path, "").await, 204);
    assert_eq!(user.list().await["entries"], json!([entry]));
    assert_eq!(user.change(Method::POST, &path, "Second entry").await, 201);
    let log = admin.list().await;
    let second = log["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["author_id"] == json!(user.profile))
        .unwrap();
    let second_path = format!("{path}/{}", second["id"].as_str().unwrap());
    assert_eq!(admin.change(Method::DELETE, &second_path, "").await, 204);
    assert_eq!(user.list().await["entries"], json!([entry]));
}

#[tokio::test]
async fn a_stale_tab_cannot_log_as_the_account_now_signed_in() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let (grace, _, _) = grace_joins(&app, &ada).await;
    let user = Editor::open(&app, &grace).await;
    let stale = Editor {
        cookie: &ada,
        ..user
    };
    let printer = registered_printer(&db.pool).await;
    let response = stale
        .request(Method::POST, &format!("{printer}/maintenance"))
        .json(&json!({"work":"Stale draft","performed_on":"2024-11-30"}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 409);
    assert_eq!(
        response.json::<Value>().await.unwrap()["code"],
        "maintenance_access_changed"
    );
    assert_eq!(
        Editor::open(&app, &ada).await.list().await["entries"],
        json!([])
    );
}

#[tokio::test]
async fn assigned_users_can_complete_combined_tasks_but_cannot_manage_them_or_see_other_reminders()
{
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let (_, mut key, grace) = grace_joins(&app, &ada).await;
    let assigned = registered_printer(&db.pool).await;
    let unassigned = registered_printer(&db.pool).await;
    let grace: Uuid = grace.parse().unwrap();
    permissions::change(
        &app.host,
        &headers(&ada),
        grace,
        0,
        Grant::User(Some(vec![assigned])),
    )
    .await
    .unwrap();
    let cookie = login(&app, &mut key).await;
    let admin = Editor::open(&app, &ada).await;
    let user = Editor::open(&app, &cookie).await;
    let draft = json!({
        "work":"Check desiccant","interval_count":1,"interval_unit":"months","interval_hours":12
    });
    let make = json!({"task":draft,"last_done_on":"2024-01-31"});

    add_combined_task(&admin, assigned, 3_600, &make).await;
    add_combined_task(&admin, unassigned, 7_200, &make).await;
    let full = admin.list().await;
    let own = user.list().await;
    assert_eq!(own["printers"].as_array().unwrap().len(), 1);
    assert_eq!(own["printers"][0]["print_hours"]["seconds"], 3_600);
    let tasks = own["tasks"].as_array().unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0]["printer_id"], json!(assigned));
    let task = tasks[0]["id"].as_str().unwrap();
    let own_path = format!("{assigned}/maintenance-tasks/{task}");
    let hidden = full["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|task| task["printer_id"] == json!(unassigned))
        .unwrap();
    let hidden_path = format!(
        "{unassigned}/maintenance-tasks/{}",
        hidden["id"].as_str().unwrap()
    );
    assert_eq!(
        user.request(Method::GET, "maintenance-due")
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap(),
        json!({"counts": {(assigned.to_string()): 1}})
    );

    let mismatched = format!("{unassigned}/maintenance-tasks/{task}/complete");
    assert_task_refusals(&admin, &user, &own_path, &hidden_path, &mismatched, &make).await;

    assert_completion_and_undo(&user, assigned, &own_path).await;
}

async fn add_combined_task(admin: &Editor<'_>, printer: Uuid, seconds: i64, draft: &Value) {
    assert_eq!(
        admin
            .request(Method::PUT, &format!("{printer}/maintenance-hours"))
            .json(&json!({"source":"manual","seconds":seconds}))
            .send()
            .await
            .unwrap()
            .status(),
        204
    );
    assert_eq!(
        admin
            .request(Method::POST, &format!("{printer}/maintenance-tasks"))
            .json(draft)
            .send()
            .await
            .unwrap()
            .status(),
        201
    );
}

async fn assert_task_refusals(
    admin: &Editor<'_>,
    user: &Editor<'_>,
    own_path: &str,
    hidden_path: &str,
    mismatched: &str,
    make: &Value,
) {
    let (tasks, _) = own_path.rsplit_once('/').unwrap();
    let printer = tasks.split('/').next().unwrap();
    for request in [
        user.request(Method::PUT, &format!("{printer}/maintenance-hours"))
            .json(&json!({"source":"manual","seconds":0})),
        user.request(Method::POST, tasks).json(make),
        user.request(Method::PUT, own_path)
            .json(&json!({"task":make["task"],"enabled":false})),
        user.request(Method::DELETE, own_path),
        user.request(Method::POST, &format!("{hidden_path}/complete")),
        user.request(Method::POST, mismatched),
    ] {
        assert_eq!(request.send().await.unwrap().status(), 403);
    }
    assert_eq!(
        admin
            .request(Method::POST, mismatched)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
}

async fn assert_completion_and_undo(user: &Editor<'_>, assigned: Uuid, own_path: &str) {
    let result = user
        .request(Method::POST, &format!("{own_path}/complete"))
        .send()
        .await
        .unwrap();
    assert_eq!(result.status(), 201);
    let id: Uuid = result.json().await.unwrap();
    let log = user.list().await;
    assert_eq!(log["entries"][0]["id"], json!(id));
    assert_eq!(log["entries"][0]["author_id"], json!(user.profile));
    assert_eq!(log["entries"][0]["performed_on"], log["today"]);
    assert_eq!(log["tasks"][0]["print_seconds_remaining"], 43_200);
    let entry = format!("{assigned}/maintenance/{id}");
    let part = record_stock_use(user, &entry, log["today"].as_str().unwrap()).await;
    assert_eq!(user.change(Method::DELETE, &entry, "").await, 204);
    assert_eq!(on_hand(user, part).await, 2);
    let log = user.list().await;
    assert_eq!(log["tasks"][0]["due_on"], "2024-02-29");
    assert_eq!(log["tasks"][0]["print_seconds_remaining"], Value::Null);
}

async fn record_stock_use(editor: &Editor<'_>, path: &str, performed_on: &str) -> Uuid {
    let created = editor
        .request(Method::POST, "supplies")
        .json(&json!({"name": "Lubricant oil", "unit": "bottle", "on_hand": 2}))
        .send()
        .await
        .unwrap();
    assert_eq!(created.status(), StatusCode::CREATED);
    let created: Value = created.json().await.unwrap();
    let part: Uuid = serde_json::from_value(created["id"].clone()).unwrap();
    let corrected = editor
        .request(Method::PUT, path)
        .json(&json!({
            "work": "Check desiccant", "performed_on": performed_on, "stock_part_id": part,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(corrected.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        editor.list().await["entries"][0]["part_used"],
        json!({
            "part_id": part, "name": "Lubricant oil", "unit": "bottle", "deducted": true,
        })
    );
    assert_eq!(on_hand(editor, part).await, 1);
    part
}

async fn on_hand(editor: &Editor<'_>, part: Uuid) -> i64 {
    let response = editor
        .request(Method::GET, &format!("supplies/{part}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let stock: Value = response.json().await.unwrap();
    stock["item"]["on_hand"].as_i64().unwrap()
}
