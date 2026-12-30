use std::sync::{Arc, Mutex};

use axum::http::header;
use prism3d_host_db::{Pool, query_pool};
use sea_query::{Expr, ExprTrait, Func, Query};
use serde_json::json;
use test_support::HostDatabase;

use super::super::*;
use crate::Product;
use crate::browser_sessions;
use crate::hosted_approval::tests::broker::{
    Broker, CLUB_SUBJECT, GITHUB_SUBJECT, HOME_SUBJECT, ProviderEvidence,
};
use crate::hosted_approval::tests::https::{broker_router, endpoint, tls};

pub(in crate::hosted_approval) const HOME_PROFILE: Uuid = Uuid::from_u128(1010);
pub(in crate::hosted_approval) const OTHER_PROFILE: Uuid = Uuid::from_u128(1020);

pub(in crate::hosted_approval) struct Fixture {
    _home: HostDatabase,
    _club: HostDatabase,
    pub home: Host,
    pub club: Host,
    broker: Arc<Mutex<Broker>>,
    server: tls::Server,
    pub browser: BrowserProof,
    pub tab: TabProof,
}

impl Fixture {
    pub async fn start() -> Self {
        let (home_db, club_db) = tokio::join!(HostDatabase::start(), HostDatabase::start());
        let listener = tls::Loopback::bind().await;
        let endpoint = endpoint(listener.address);
        let mut broker = Broker::at(endpoint.clone());
        let home = host(&mut broker, &home_db.pool, 2, "home");
        let club = host(&mut broker, &club_db.pool, 3, "club");
        seed_profile(&home.pool, HOME_PROFILE, "admin").await;
        seed_profile(&club.pool, OTHER_PROFILE, "user").await;
        let broker = Arc::new(Mutex::new(broker));
        let server = listener.serve(broker_router(endpoint, broker.clone(), || {
            server_time(Utc::now())
        }));
        Self {
            _home: home_db,
            _club: club_db,
            home,
            club,
            broker,
            server,
            browser: BrowserProof::from_bytes([4; 32]),
            tab: TabProof::from_bytes([5; 32]),
        }
    }

    pub async fn returning(
        &mut self,
        club: bool,
        provider: ProviderEvidence,
        mode: Mode,
    ) -> (ReturningApproval, RetrievedApproval) {
        let host = if club { &self.club } else { &self.home };
        let pending = ReturningApproval::start(host, mode, &self.browser, &self.tab)
            .await
            .unwrap();
        let request = pending.request();
        self.confirm(request, provider);
        let result = pending
            .poll(host)
            .unwrap()
            .retrieve(&self.server.client())
            .await
            .unwrap()
            .unwrap();
        (pending, result)
    }

    pub fn confirm(&self, request: &ApprovalRequest, provider: ProviderEvidence) {
        {
            let mut broker = self.broker.lock().unwrap();
            broker.register(request);
            broker.provider_return(request.id(), provider);
            broker.confirm(request.id(), server_time(Utc::now()));
        }
    }

    pub fn transport(&self) -> crate::hosted_approval::ApprovalHttp {
        self.server.client()
    }

    pub async fn complete(
        &self,
        pending: &mut ReturningApproval,
        reply: &RetrievedApproval,
    ) -> Result<CompletedSignIn, CompletionError> {
        pending
            .complete(
                &self.home,
                reply,
                &self.browser,
                &self.tab,
                &HeaderMap::new(),
            )
            .await
    }

    pub fn duplicate(&self, approval: &ReturningApproval) -> ReturningApproval {
        ReturningApproval {
            scope: approval.scope,
            mode: approval.mode,
            pending: PendingApproval::new(approval.request().clone(), &self.browser, &self.tab),
        }
    }

    pub fn direct_result(
        &self,
        request: &ApprovalRequest,
        iat: ServerTime,
        provider: ProviderEvidence,
    ) -> RetrievedApproval {
        let subject = match provider {
            ProviderEvidence::Google => HOME_SUBJECT,
            ProviderEvidence::GitHub => GITHUB_SUBJECT,
        };
        self.signed(request, iat, ResultId(Uuid::new_v4()), subject)
    }

    pub fn same_result_id(&self, request: &ApprovalRequest, id: ResultId) -> RetrievedApproval {
        self.signed(request, server_time(Utc::now()), id, HOME_SUBJECT)
    }

    fn signed(
        &self,
        request: &ApprovalRequest,
        iat: ServerTime,
        id: ResultId,
        subject: u128,
    ) -> RetrievedApproval {
        let broker = self.broker.lock().unwrap();
        RetrievedApproval(broker.sign(&json!({
            "iss": broker.issuer().as_str(),
            "aud": request.installation(),
            "sub": Uuid::from_u128(subject),
            "provider": "github",
            "request_id": request.id(),
            "nonce": serde_json::to_value(request).unwrap()["nonce"],
            "origin": request.origin(),
            "purpose": request.purpose(),
            "iat": iat,
            "exp": request.expires_at(),
            "jti": id,
        })))
    }

    pub async fn link_google(&self) {
        link(&self.home, 2, HOME_SUBJECT, HOME_PROFILE).await;
        link(&self.club, 3, CLUB_SUBJECT, OTHER_PROFILE).await;
    }

    pub async fn link_github(&self) {
        link(&self.home, 2, GITHUB_SUBJECT, HOME_PROFILE).await;
    }

    pub async fn sign_in_another_profile(&self) -> HeaderMap {
        seed_profile(&self.home.pool, OTHER_PROFILE, "user").await;
        let key = Uuid::new_v4();
        let insert = Query::insert()
            .into_table("passkeys")
            .columns(["id", "profile_id", "credential_id", "credential", "label"])
            .values_panic([
                key.into(),
                OTHER_PROFILE.into(),
                key.as_bytes().to_vec().into(),
                json!({}).into(),
                "Fixture authenticator".into(),
            ])
            .take();
        query_pool!(&self.home.pool, insert, query_with, execute).unwrap();
        let mut tx = self.home.pool.begin().await.unwrap();
        let issued = browser_sessions::issue(
            &mut tx,
            Proof {
                installation_id: installation_id(&self.home.session_key),
                profile_id: OTHER_PROFILE,
                access_version: 0,
                way: Way::Passkey(key),
                direct_proof_at: None,
            },
            Mode::Personal,
            Utc::now(),
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
        cookie(&set_session(&issued, &self.home.public_url))
    }
}

fn host(broker: &mut Broker, pool: &Pool, registration: u8, name: &str) -> Host {
    Host {
        product: Product::Prism3D,
        pool: pool.clone(),
        grant_fences: Default::default(),
        session_key: [registration; 32].into(),
        public_url: format!("https://{name}.invalid"),
        providers: Default::default(),
        hosted_approvals: Some(Arc::new(broker.workshop(registration, name))),
        http: reqwest::Client::new(),
        login_index: None,
        web_index: None,
    }
}

pub(super) async fn seed_profile(pool: &Pool, profile: Uuid, role: &str) {
    let insert = Query::insert()
        .into_table("profiles")
        .columns(["id", "name", "workshop_role"])
        .values_panic([profile.into(), "Existing member".into(), role.into()])
        .take();
    query_pool!(pool, insert, query_with, execute).unwrap();
}

pub(super) async fn link(host: &Host, registration: u128, subject: u128, profile: Uuid) {
    let issuer = configured(host).unwrap().broker.issuer();
    let insert = Query::insert()
        .into_table("hosted_identity_links")
        .columns(["id", "registration_id", "issuer", "subject", "profile_id"])
        .values_panic([
            Uuid::new_v4().into(),
            Uuid::from_u128(registration).into(),
            issuer.into(),
            Uuid::from_u128(subject).into(),
            profile.into(),
        ])
        .take();
    query_pool!(&host.pool, insert, query_with, execute).unwrap();
}

pub(in crate::hosted_approval) fn cookie(value: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        value.split(';').next().unwrap().parse().unwrap(),
    );
    headers
}

pub(super) fn assert_cookie_attributes(value: &str, personal: bool) {
    let attributes: Vec<_> = value.split("; ").skip(1).collect();
    match (personal, attributes.as_slice()) {
        (false, ["HttpOnly", "SameSite=Lax", "Path=/", "Secure"]) => (),
        (true, ["HttpOnly", "SameSite=Lax", "Path=/", age, "Secure"]) => {
            let seconds: u64 = age.strip_prefix("Max-Age=").unwrap().parse().unwrap();
            assert!((14 * 24 * 60 * 60 - 60..=14 * 24 * 60 * 60).contains(&seconds));
        }
        _ => panic!("unexpected session attributes: {attributes:?}"),
    }
}

pub(in crate::hosted_approval) async fn rows(pool: &Pool, table: &'static str) -> i64 {
    let select = Query::select()
        .expr(Func::count(Expr::val(1)))
        .from(table)
        .take();
    query_pool!(pool, select, query_scalar_with, fetch_one).unwrap()
}

pub(in crate::hosted_approval) async fn state(pool: &Pool, request: RequestId) -> String {
    let select = Query::select()
        .column("state")
        .from("hosted_approval_outcomes")
        .and_where(Expr::col("request_id").eq(request.uuid()))
        .take();
    query_pool!(pool, select, query_scalar_with, fetch_one).unwrap()
}

pub(super) async fn rename_session_table(pool: &Pool, make_unavailable: bool) {
    let rename = if make_unavailable {
        "alter table browser_sessions rename to unavailable_browser_sessions"
    } else {
        "alter table unavailable_browser_sessions rename to browser_sessions"
    };
    match pool {
        Pool::Sqlite(db) => sqlx::query(rename)
            .execute(db)
            .await
            .unwrap()
            .rows_affected(),
        Pool::Postgres(db) => sqlx::query(rename)
            .execute(db)
            .await
            .unwrap()
            .rows_affected(),
    };
}
