use super::*;

#[tokio::test]
async fn admin_pages_require_an_admin() {
    let db = common::database().await;
    let provider = common::test_provider();
    let user = common::session_cookie(&db.host_pool, provider.id).await;
    let admin = common::admin_cookie(&db.host_pool, provider.id).await;
    let options = Options {
        providers: vec![provider],
        workshop_index: Some("Timelapse shell".into()),
        ..Options::default()
    };
    let app = common::serve_with(&db, options).await;
    for page in [
        "/printers/timelapses".to_owned(),
        "/automations".to_owned(),
        format!("/plate-check/{}", Uuid::new_v4()),
    ] {
        let path = format!("{}{page}", app.url);
        let anonymous = fetch(path.clone(), None).await;
        assert_eq!(anonymous.status(), 303);
        assert_eq!(
            location(&anonymous),
            format!("/login?next={}", urlencoding::encode(&page))
        );
        assert_eq!(fetch(path.clone(), Some(&user)).await.status(), 403);
        let allowed = fetch(path, Some(&admin)).await;
        assert_eq!(allowed.status(), 200);
        assert_eq!(allowed.text().await.unwrap(), "Timelapse shell");
    }
    db.host_pool.close().await;
    assert_eq!(
        fetch(format!("{}/printers/timelapses", app.url), Some(&admin))
            .await
            .status(),
        500
    );
}

#[tokio::test]
async fn the_fallback_workshop_escapes_printer_and_job_text_and_requires_sign_in() {
    let db = common::database().await;
    let Workshop { app, provider, .. } = workshop_with(&db, Options::default()).await;
    let user = user_cookie(&app, provider).await;
    let empty = fetch(app.url.clone(), Some(&user)).await;
    assert_eq!(empty.status(), 200);
    let empty = Page::parse(&empty.text().await.unwrap());
    assert_eq!(printer_cards(&empty), []);
    assert_eq!(
        workshop_notes(&empty).last(),
        Some(&"No printers connected.")
    );

    crate::machines_sql!(
        &db.pool,
        sqlx::query(
            "insert into printers (id, name, address, status, job_name, job_state)
             values ($1, 'A & B', 'http://127.0.0.1:9', 'connected', $2, 'printing'),
                    ($3, 'Reserve', 'http://127.0.0.1:10', null, null, null)",
        )
        .bind(Uuid::new_v4())
        .bind(r#"<img src="plate">.gcode"#)
        .bind(Uuid::new_v4()),
        execute
    )
    .unwrap();
    let page = fetch(app.url.clone(), Some(&user)).await;
    assert_eq!(page.status(), 200);
    let page = Page::parse(&page.text().await.unwrap());
    assert_eq!(
        printer_cards(&page),
        [
            ("A & B", r#"connected · <img src="plate">.gcode (printing)"#),
            ("Reserve", "unknown · No job"),
        ]
    );
    assert!(page.named("img").is_empty(), "a job's name is never markup");
    assert_eq!(
        workshop_notes(&page).len(),
        1,
        "only the note about the web app"
    );

    let locked = fetch(app.url, None).await;
    assert_eq!(locked.status(), 303);
    assert_eq!(location(&locked), "/login?next=%2F");
    assert_eq!(
        locked.text().await.unwrap(),
        "",
        "nothing is served before sign-in"
    );
}

#[tokio::test]
async fn a_built_workshop_checks_access_before_serving_the_index() {
    let db = common::database().await;
    let provider = common::test_provider();
    let cookie = common::session_cookie(&db.host_pool, provider.id).await;
    let index = "<div id=\"root\">Workshop shell</div>";
    let options = Options {
        providers: vec![provider],
        workshop_index: Some(index.into()),
        ..Options::default()
    };
    let app = common::serve_with(&db, options).await;
    let anonymous = fetch(app.url.clone(), None).await;
    assert_eq!(location(&anonymous), "/login?next=%2F");
    let signed_in = fetch(app.url.clone(), Some(&cookie)).await;
    assert_eq!(signed_in.status(), 200);
    assert_eq!(signed_in.text().await.unwrap(), index);

    db.host_pool.close().await;
    let unavailable = fetch(app.url, Some(&cookie)).await;
    assert_eq!(unavailable.status(), 500);
    assert!(!unavailable.text().await.unwrap().contains(index));
}
