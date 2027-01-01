use super::*;

const PARTS: &str = "/api/printers/supplies";

#[tokio::test]
async fn a_verified_user_alters_shared_stock_and_a_suspended_user_cannot() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let (grace, _, profile) = grace_joins(&app, &ada).await;
    let input = json!({"name":"Spare build plate","on_hand":3});
    let (status, reply) = call(&app, &grace, Method::POST, PARTS, Some(input.clone())).await;
    assert_eq!(status, StatusCode::CREATED, "{reply}");
    let id = reply["id"].as_str().unwrap();
    let path = format!("{PARTS}/{id}");
    let stock = format!("{path}/stock");

    let (status, reply) = call(&app, &ada, Method::GET, &path, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(reply["item"]["on_hand"], 3);
    assert_eq!(reply["history"][0]["author_id"], profile);
    let body = json!({"kind":"use","revision":1,"quantity":1});
    let wrong_profile = common::client()
        .post(format!("{}{stock}", app.url))
        .header("cookie", &grace)
        .header("x-filament-if-profile", Uuid::new_v4().to_string())
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_profile.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        call(&app, &grace, Method::POST, &stock, Some(body)).await.0,
        StatusCode::NO_CONTENT
    );

    let version = preview(&app, &grace, StatusCode::OK).await["version"]
        .as_i64()
        .unwrap();
    permissions::change(
        &app.host,
        &headers(&ada),
        profile.parse().unwrap(),
        version,
        Grant::Suspended,
    )
    .await
    .unwrap();
    assert_eq!(
        call(&app, &grace, Method::GET, PARTS, None).await.0,
        StatusCode::UNAUTHORIZED
    );
    let body = json!({"kind":"use","revision":2,"quantity":1});
    assert_eq!(
        call(&app, &grace, Method::POST, &stock, Some(body)).await.0,
        StatusCode::UNAUTHORIZED
    );
    let (status, saved) = call(&app, &ada, Method::GET, &path, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved["item"]["on_hand"], 2);
    assert_eq!(saved["history"].as_array().unwrap().len(), 2);
    assert_eq!(saved["history"][0]["author_id"], profile);
}
