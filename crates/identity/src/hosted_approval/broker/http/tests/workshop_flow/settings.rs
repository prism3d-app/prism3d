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
    let club_owner = local_passkey_session(&club.host).await;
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
        json!({"links":[home_link],"fresh_local_proof":true})
    );
    assert_eq!(
        list(&club, &club_owner).await,
        json!({"links":[club_link],"fresh_local_proof":true})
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
