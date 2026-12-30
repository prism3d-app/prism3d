mod proof;

use super::*;

const LINKS: &str = "/api/session/hosted-links";

impl Site {
    fn link_post(&self, path: &str, body: Value) -> reqwest::RequestBuilder {
        Client::new()
            .post(format!("{}{LINKS}/{path}", self.url))
            .header(ACTION, "browser")
            .header(header::ORIGIN, &self.host.public_url)
            .json(&body)
    }

    fn link_list(&self) -> reqwest::RequestBuilder {
        Client::new().get(format!("{}{LINKS}", self.url))
    }

    fn unlink(&self, id: &str, owner: &http::HeaderMap) -> reqwest::RequestBuilder {
        Client::new()
            .delete(format!("{}{LINKS}/{id}", self.url))
            .header(ACTION, "browser")
            .header(header::ORIGIN, &self.host.public_url)
            .headers(owner.clone())
    }

    async fn begin_link(&self, owner: &http::HeaderMap, seed: u8) -> Attempt {
        let tab = tab(seed);
        let response = self
            .link_post("start", json!({"provider":"google","tab_proof":tab}))
            .headers(owner.clone())
            .send()
            .await
            .unwrap();
        Attempt::started(response, tab).await
    }
}

impl Attempt {
    fn link_post(
        &self,
        site: &Site,
        path: &str,
        tab: &str,
        owner: &http::HeaderMap,
    ) -> reqwest::RequestBuilder {
        let cookie = match owner.get(header::COOKIE) {
            Some(session) => format!("{}; {}", self.browser, session.to_str().unwrap()),
            None => self.browser.clone(),
        };
        site.link_post(path, json!({"id":self.id,"tab_proof":tab}))
            .header(header::COOKIE, cookie)
    }
}

async fn list(site: &Site, owner: &http::HeaderMap) -> Value {
    let response = site
        .link_list()
        .headers(owner.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[header::CACHE_CONTROL],
        "private, no-store"
    );
    response.json().await.unwrap()
}

async fn finish(site: &Site, attempt: &Attempt, owner: &http::HeaderMap) -> Value {
    let response = attempt
        .link_post(site, "poll", &attempt.tab, owner)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let cookies: Vec<_> = response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .collect();
    assert_eq!(cookies.len(), 1);
    let name = attempt.browser.split_once('=').unwrap().0;
    assert_eq!(
        cookies[0].to_str().unwrap(),
        format!("{name}=; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=0")
    );
    let linked = response.json::<Value>().await.unwrap()["linked"].clone();
    Uuid::parse_str(linked.as_str().unwrap()).unwrap();
    linked
}

#[tokio::test]
async fn settings_links_only_the_initiating_profile_on_each_workshop() {
    let (fixture, running) = working_broker().await;
    let home = Site::new(&running, 2, HOME_ORIGIN).await;
    let club = Site::new(&running, 3, CLUB_ORIGIN).await;
    let home_owner = local_passkey_session(&home.host).await;
    let club_owner = passkey_session(&club.host, "user").await;
    let other_admin = local_passkey_session(&home.host).await;
    let before = checked_session(&home.host, &home_owner)
        .await
        .unwrap()
        .unwrap();

    status_only(home.link_list(), StatusCode::UNAUTHORIZED).await;
    assert_eq!(
        list(&home, &home_owner).await,
        json!({"links":[],"fresh_local_proof":true})
    );
    let first = home.begin_link(&home_owner, 1).await;
    let second = club.begin_link(&club_owner, 2).await;
    status_only(first.post(&home, "poll", &first.tab), StatusCode::FORBIDDEN).await;
    status_only(
        first.link_post(&home, "poll", &second.tab, &home_owner),
        StatusCode::FORBIDDEN,
    )
    .await;
    status_only(
        first.link_post(&club, "poll", &first.tab, &club_owner),
        StatusCode::GONE,
    )
    .await;
    confirm(&first.link, "google", &running, &fixture).await;
    confirm(&second.link, "google", &running, &fixture).await;
    let home_link = finish(&home, &first, &home_owner).await;
    let club_link = finish(&club, &second, &club_owner).await;
    assert_ne!(home_link, club_link);
    assert_eq!(
        list(&home, &home_owner).await,
        json!({"links":[{"id":home_link,"provider":"google"}],"fresh_local_proof":true})
    );
    assert_eq!(
        list(&club, &club_owner).await,
        json!({"links":[{"id":club_link,"provider":"google"}],"fresh_local_proof":true})
    );
    assert_eq!(list(&home, &other_admin).await["links"], json!([]));
    assert_eq!(
        checked_session(&home.host, &home_owner).await.unwrap(),
        Some(before)
    );
    status_only(
        first.link_post(&home, "poll", &first.tab, &home_owner),
        StatusCode::GONE,
    )
    .await;
}

#[tokio::test]
async fn settings_refuses_changed_local_authority_and_cancels_without_the_broker() {
    let (fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let owner = local_passkey_session(&site.host).await;
    let other = local_passkey_session(&site.host).await;
    let start = json!({"provider":"google","tab_proof":tab(1)});
    let no_session = site.link_post("start", start.clone()).send().await.unwrap();
    assert_eq!(no_session.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        no_session.json::<Value>().await.unwrap()["code"],
        "local_proof"
    );

    let attempt = site.begin_link(&owner, 2).await;
    let cancelled = site.begin_link(&owner, 3).await;
    status_only(
        cancelled.link_post(&site, "poll", &cancelled.tab, &owner),
        StatusCode::ACCEPTED,
    )
    .await;
    let retry = cancelled
        .link_post(&site, "poll", &cancelled.tab, &owner)
        .send()
        .await
        .unwrap();
    assert_eq!(retry.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(retry.headers()[header::RETRY_AFTER], "2");
    confirm(&attempt.link, "google", &running, &fixture).await;
    let changed = attempt
        .link_post(&site, "poll", &attempt.tab, &other)
        .send()
        .await
        .unwrap();
    assert_eq!(changed.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(changed.headers().get(header::SET_COOKIE), None);
    assert_eq!(
        changed.json::<Value>().await.unwrap()["code"],
        "local_proof"
    );

    running.server.stop().await;
    status_only(
        site.link_post("start", start).headers(owner.clone()),
        StatusCode::SERVICE_UNAVAILABLE,
    )
    .await;
    let response = attempt
        .link_post(&site, "cancel", &attempt.tab, &http::HeaderMap::new())
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert!(response.headers().get(header::SET_COOKIE).is_some());
    assert_eq!(list(&site, &owner).await["links"], json!([]));
    assert_eq!(list(&site, &other).await["links"], json!([]));
}

async fn hosted_session(
    site: &Site,
    fixture: &Fixture,
    running: &Running,
    seed: u8,
) -> http::HeaderMap {
    let attempt = site.start("google", seed).await;
    confirm(&attempt.link, "google", running, fixture).await;
    let response = attempt
        .post(site, "poll", &attempt.tab)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    session_headers(&response)
}

#[tokio::test]
async fn settings_uses_the_confirmed_provider_not_the_launch_hint() {
    let (fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let owner = local_passkey_session(&site.host).await;
    // This helper selects Google for the review UI; the verified method is GitHub.
    let attempt = site.begin_link(&owner, 1).await;
    confirm(&attempt.link, "github", &running, &fixture).await;
    let link = finish(&site, &attempt, &owner).await;
    assert_eq!(
        list(&site, &owner).await,
        json!({"links":[{"id":link,"provider":"github"}],"fresh_local_proof":true})
    );
}

#[tokio::test]
async fn a_successful_hosted_sign_in_labels_an_existing_unlabeled_link() {
    let (fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let profile = linked(&site, 2, "admin", "google", &running, &fixture).await;
    let select = Query::select()
        .from("hosted_identity_links")
        .columns(["id", "provider"])
        .take();
    let (link, provider): (Uuid, Option<String>) =
        query_pool!(&site.host.pool, select, query_as_with, fetch_one).unwrap();
    assert_eq!(provider, None);
    let browser = hosted_session(&site, &fixture, &running, 1).await;
    assert_eq!(
        checked_session(&site.host, &browser)
            .await
            .unwrap()
            .unwrap()
            .profile_id,
        profile
    );
    assert_eq!(
        list(&site, &browser).await,
        json!({"links":[{"id":link,"provider":"google"}],"fresh_local_proof":false})
    );
}

#[tokio::test]
async fn ending_a_hosted_browser_does_not_disconnect_the_online_method() {
    let (fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let owner = local_passkey_session(&site.host).await;
    let attempt = site.begin_link(&owner, 1).await;
    confirm(&attempt.link, "google", &running, &fixture).await;
    let link = finish(&site, &attempt, &owner).await;
    let hosted = hosted_session(&site, &fixture, &running, 2).await;
    running.server.stop().await;
    let url = format!("{}/api/session/browsers", site.url);
    let client = Client::new();
    let browsers = client
        .get(&url)
        .headers(owner.clone())
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let target = &browsers["others"][0];
    assert_eq!(target["label"], "Prism3D Identity");
    assert_eq!(target["mode"], "shared");
    status_only(
        client
            .post(format!("{url}/revoke"))
            .headers(owner.clone())
            .header(header::ORIGIN, HOME_ORIGIN)
            .header("X-Prism3D-Session-Action", "sign-out-others")
            .json(&json!({"current": browsers["current"]["id"], "scope":"one", "id":target["id"]})),
        StatusCode::NO_CONTENT,
    )
    .await;
    assert_eq!(checked_session(&site.host, &hosted).await.unwrap(), None);
    assert_eq!(
        list(&site, &owner).await["links"],
        json!([{"id":link,"provider":"google"}])
    );
}

#[tokio::test]
async fn settings_disconnect_works_offline_and_keeps_the_proven_passkey_session() {
    let (fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let owner = local_passkey_session(&site.host).await;
    let other = local_passkey_session(&site.host).await;
    let attempt = site.begin_link(&owner, 1).await;
    confirm(&attempt.link, "google", &running, &fixture).await;
    let link = finish(&site, &attempt, &owner).await;
    let id = link.as_str().unwrap();
    assert_conflict(&site, &other, &running, &fixture).await;
    let hosted = hosted_session(&site, &fixture, &running, 2).await;
    assert_eq!(
        list(&site, &hosted).await,
        json!({"links":[{"id":link,"provider":"google"}],"fresh_local_proof":false})
    );

    running.server.stop().await;
    status_only(site.unlink(id, &other), StatusCode::NOT_FOUND).await;
    status_only(
        site.unlink(id, &owner).header(header::ORIGIN, CLUB_ORIGIN),
        StatusCode::FORBIDDEN,
    )
    .await;
    let refused = site.unlink(id, &hosted).send().await.unwrap();
    assert_eq!(refused.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        refused.json::<Value>().await.unwrap()["code"],
        "local_proof"
    );

    let removed = site.unlink(id, &owner).send().await.unwrap();
    assert_eq!(removed.status(), StatusCode::OK);
    assert_eq!(removed.headers().get(header::SET_COOKIE), None);
    assert_eq!(
        removed.json::<Value>().await.unwrap(),
        json!({"ended_browsers":1})
    );
    assert_eq!(
        list(&site, &owner).await,
        json!({"links":[],"fresh_local_proof":true})
    );
    assert_eq!(list(&site, &other).await["links"], json!([]));
    status_only(site.link_list().headers(hosted), StatusCode::UNAUTHORIZED).await;
    status_only(site.unlink(id, &owner), StatusCode::NOT_FOUND).await;
}

async fn assert_conflict(
    site: &Site,
    other: &http::HeaderMap,
    running: &Running,
    fixture: &Fixture,
) {
    let duplicate = site.begin_link(other, 3).await;
    confirm(&duplicate.link, "google", running, fixture).await;
    let refusal = duplicate
        .link_post(site, "poll", &duplicate.tab, other)
        .send()
        .await
        .unwrap();
    assert_eq!(refusal.status(), StatusCode::CONFLICT);
    assert_eq!(refusal.headers().get(header::SET_COOKIE), None);
    assert_eq!(
        refusal.json::<Value>().await.unwrap(),
        json!({"code":"link_conflict","error":"This online sign-in could not be linked."})
    );
}
