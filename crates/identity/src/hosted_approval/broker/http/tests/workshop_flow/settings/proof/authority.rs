use super::*;

#[tokio::test]
async fn the_link_assertion_cannot_sign_in_or_issue_a_new_session() {
    let (_fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let owner = stale(&site).await;
    let caller = checked_session(&site.host, &owner).await.unwrap().unwrap();
    let mut body = answer(&site, &owner, KEY, 1).await;
    let proof = &mut body["proof"];
    proof["credential"]["response"]["userHandle"] =
        json!(URL_SAFE_NO_PAD.encode(caller.profile_id.as_bytes()));
    let cookie = format!("prism3d_passkey={}", proof["ceremony"].as_str().unwrap());
    let response = Client::new()
        .post(format!("{}/login/passkey", site.url))
        .header(header::COOKIE, cookie)
        .json(&proof["credential"])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(response.headers().get(header::SET_COOKIE), None);
    assert_eq!(response.json::<Value>().await.unwrap()["error"], "denied");
    begin(&site, &owner, body).await;
    assert_eq!(count(&site, "browser_sessions").await, 1);
}

async fn fresh_browser(site: &Site, profile: Uuid) -> HeaderMap {
    let url = format!("{}/login/passkey", site.url);
    let client = Client::new();
    let options = client
        .post(format!("{url}/options"))
        .json(&json!({"remember":true}))
        .send()
        .await
        .unwrap();
    let cookie = cookie_pair(&options);
    let mut answer = authenticator::assertion(&options.json().await.unwrap(), HOME_ORIGIN, KEY, 1);
    answer["response"]["userHandle"] = json!(URL_SAFE_NO_PAD.encode(profile.as_bytes()));
    let signed_in = client
        .post(url)
        .header(header::COOKIE, cookie)
        .json(&answer)
        .send()
        .await
        .unwrap();
    assert_eq!(signed_in.status(), StatusCode::NO_CONTENT);
    session_headers(&signed_in)
}

#[tokio::test]
async fn removing_the_proof_key_but_not_the_session_key_stops_start_and_completion() {
    let (fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let owner = stale(&site).await;
    let caller = checked_session(&site.host, &owner).await.unwrap().unwrap();
    let key = add_key(&site, caller.profile_id, OTHER).await;
    let first = answer(&site, &owner, OTHER, 1).await;
    let attempt = begin(&site, &owner, first).await;
    let second = answer(&site, &owner, OTHER, 2).await;
    confirm(&attempt.link, "github", &running, &fixture).await;
    let device = fresh_browser(&site, caller.profile_id).await;
    status_only(
        Client::new()
            .delete(format!("{}/api/people/passkeys/{key}", site.url))
            .headers(device),
        StatusCode::NO_CONTENT,
    )
    .await;
    refused(start(&site, &owner, second)).await;
    refused(attempt.link_post(&site, "poll", &attempt.tab, &owner)).await;
    assert_eq!(list(&site, &owner).await["links"], json!([]));
}

#[tokio::test]
async fn renaming_the_verified_key_keeps_the_same_link_authority() {
    let (fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let owner = stale(&site).await;
    let caller = checked_session(&site.host, &owner).await.unwrap().unwrap();
    let key = add_key(&site, caller.profile_id, OTHER).await;
    let body = answer(&site, &owner, OTHER, 1).await;
    let attempt = begin(&site, &owner, body).await;
    let device = fresh_browser(&site, caller.profile_id).await;
    status_only(
        Client::new()
            .patch(format!("{}/api/people/passkeys/{key}", site.url))
            .headers(device)
            .json(&json!({"label":"Backup key"})),
        StatusCode::NO_CONTENT,
    )
    .await;
    confirm(&attempt.link, "github", &running, &fixture).await;
    let link = finish(&site, &attempt, &owner).await;
    assert_eq!(
        list(&site, &owner).await["links"],
        json!([{"id":link,"provider":"github"}])
    );
}

#[tokio::test]
async fn suspension_during_online_approval_prevents_linking() {
    let (fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let owner = stale(&site).await;
    let body = answer(&site, &owner, KEY, 1).await;
    let attempt = begin(&site, &owner, body).await;
    confirm(&attempt.link, "github", &running, &fixture).await;
    let suspend = Query::update()
        .table("profiles")
        .value("suspended", true)
        .take();
    query_pool!(&site.host.pool, suspend, query_with, execute).unwrap();
    refused(attempt.link_post(&site, "poll", &attempt.tab, &owner)).await;
    assert_eq!(count(&site, "hosted_identity_links").await, 0);
}
