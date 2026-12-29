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
async fn assigned_users_can_complete_calendar_tasks_but_cannot_manage_them_or_see_other_reminders()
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
    let draft = json!({"work":"Check desiccant","interval_count":1,"interval_unit":"months"});
    let make = json!({"task":draft,"last_done_on":"2024-01-31"});

    for printer in [assigned, unassigned] {
        assert_eq!(
            admin
                .request(Method::POST, &format!("{printer}/maintenance-tasks"))
                .json(&make)
                .send()
                .await
                .unwrap()
                .status(),
            201
        );
    }
    let full = admin.list().await;
    let own = user.list().await;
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

    assert_eq!(
        user.request(Method::POST, &format!("{assigned}/maintenance-tasks"))
            .json(&make)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        user.request(Method::PUT, &own_path)
            .json(&json!({"task":draft,"enabled":false}))
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        user.request(Method::DELETE, &own_path)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        user.request(Method::POST, &format!("{hidden_path}/complete"))
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        user.request(
            Method::POST,
            &format!("{unassigned}/maintenance-tasks/{task}/complete")
        )
        .send()
        .await
        .unwrap()
        .status(),
        403
    );
    assert_eq!(
        admin
            .request(
                Method::POST,
                &format!("{unassigned}/maintenance-tasks/{task}/complete")
            )
            .send()
            .await
            .unwrap()
            .status(),
        404
    );

    let result = user
        .request(Method::POST, &format!("{own_path}/complete"))
        .send()
        .await
        .unwrap();
    assert_eq!(result.status(), 201);
    let id: Uuid = result.json().await.unwrap();
    let log = user.list().await;
    assert_eq!(log["entries"][0]["id"], json!(id));
    assert_eq!(log["entries"][0]["author_id"], json!(grace));
    assert_eq!(log["entries"][0]["performed_on"], log["today"]);
    assert_eq!(
        user.change(Method::DELETE, &format!("{assigned}/maintenance/{id}"), "")
            .await,
        204
    );
    assert_eq!(user.list().await["tasks"][0]["due_on"], "2024-02-29");
}
