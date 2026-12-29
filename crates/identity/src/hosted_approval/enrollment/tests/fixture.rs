use std::sync::Arc;

use chrono::Duration;
use prism3d_host_db::{Pool, query_pool};
use sea_query::{Expr, ExprTrait, Func, Query};
use serde_json::json;
use test_support::HostDatabase;

use super::super::*;
use crate::Product;
use crate::hosted_approval::ResultId;
use crate::hosted_approval::tests::broker::Broker;

pub(super) const SETUP: &str = "7KQM-2RX9-TB4H";
pub(super) const INVITE: &str = "JQME-9RX3-DB4H";
pub(super) const OTHER_INVITE: &str = "QWMA-9HF2-AB4J";
pub(super) const ADMIN: Uuid = Uuid::from_u128(101);
pub(super) const NAME: &str = "Workshop member";
pub(super) const SUBJECT: Uuid = Uuid::from_u128(201);
pub(super) const RESULT: ResultId = ResultId(Uuid::from_u128(301));

pub(super) struct Fixture {
    _db: HostDatabase,
    pub host: Host,
    pub browser: BrowserProof,
    pub tab: TabProof,
    broker: Broker,
}

impl Fixture {
    pub async fn start() -> Self {
        let db = HostDatabase::start().await;
        let mut broker = Broker::new();
        let host = Host {
            product: Product::Prism3D,
            pool: db.pool.clone(),
            grant_fences: Default::default(),
            session_key: [25; 32].into(),
            public_url: "https://home.invalid".into(),
            providers: Default::default(),
            hosted_approvals: Some(Arc::new(broker.workshop(2, "home"))),
            http: reqwest::Client::new(),
            login_index: None,
            web_index: None,
        };
        Self {
            _db: db,
            host,
            browser: BrowserProof::from_bytes([4; 32]),
            tab: TabProof::from_bytes([5; 32]),
            broker,
        }
    }

    pub async fn empty() -> Self {
        let world = Self::start().await;
        world.save_code(SETUP, "setup", None, None).await;
        world
    }

    pub async fn with_invite() -> Self {
        let world = Self::start().await;
        let insert = Query::insert()
            .into_table("profiles")
            .columns(["id", "name", "workshop_role"])
            .values_panic([ADMIN.into(), NAME.into(), "admin".into()])
            .take();
        query_pool!(&world.host.pool, insert, query_with, execute).unwrap();
        world.invite(INVITE).await;
        world
    }

    pub async fn invite(&self, code: &str) {
        self.save_code(
            code,
            "invite",
            Some(ADMIN),
            Some(Utc::now() + Duration::hours(1)),
        )
        .await;
    }

    pub async fn save_code(
        &self,
        code: &str,
        kind: &str,
        issuer: Option<Uuid>,
        expiry: Option<DateTime<Utc>>,
    ) {
        let insert = Query::insert()
            .into_table("join_codes")
            .columns(["id", "code_hash", "kind", "created_by", "expires_at"])
            .values_panic([
                Uuid::new_v4().into(),
                profiles::code_hash(code).into(),
                kind.into(),
                issuer.into(),
                expiry.into(),
            ])
            .take();
        query_pool!(&self.host.pool, insert, query_with, execute).unwrap();
    }

    pub async fn signup(
        &self,
        purpose: EnrollmentPurpose,
        code: &str,
    ) -> Result<Enrollment, EnrollmentError> {
        Enrollment::start(
            &self.host,
            Signup {
                purpose,
                code,
                name: NAME,
            },
            Mode::Personal,
            &self.browser,
            &self.tab,
        )
        .await
    }

    pub fn result(&self, operation: &Enrollment) -> RetrievedApproval {
        self.signed(
            operation.request(),
            operation.request().purpose(),
            SUBJECT,
            RESULT,
        )
    }

    pub fn signed(
        &self,
        request: &ApprovalRequest,
        purpose: ApprovalPurpose,
        subject: Uuid,
        result: ResultId,
    ) -> RetrievedApproval {
        let now = server_time(Utc::now());
        RetrievedApproval(self.broker.sign(&json!({
            "iss": self.broker.issuer().as_str(),
            "aud": request.installation(),
            "sub": subject,
            "provider": "google",
            "request_id": request.id(),
            "nonce": serde_json::to_value(request).unwrap()["nonce"],
            "origin": request.origin(),
            "purpose": purpose,
            "iat": now,
            "exp": request.expires_at(),
            "jti": result,
            "auth_time": now,
        })))
    }

    pub fn stage(&self, operation: &mut Enrollment, reply: &RetrievedApproval) -> Value {
        operation
            .accept_approval(&self.host, reply, &self.browser, &self.tab)
            .unwrap()
    }

    pub async fn complete(
        &self,
        operation: &mut Enrollment,
        credential: &RegisterPublicKeyCredential,
    ) -> Result<CompletedSignIn, EnrollmentError> {
        operation
            .complete(
                &self.host,
                credential,
                &self.browser,
                &self.tab,
                &HeaderMap::new(),
            )
            .await
    }

    pub async fn has_code(&self, code: &str) -> bool {
        profiles::good_code(&self.host.pool, code)
            .await
            .unwrap()
            .is_some()
    }

    pub async fn state(&self, operation: &Enrollment) -> (String, Option<Uuid>) {
        let select = Query::select()
            .columns(["state", "result_id"])
            .from("hosted_approval_outcomes")
            .and_where(Expr::col("request_id").eq(operation.request().id().uuid()))
            .take();
        query_pool!(&self.host.pool, select, query_as_with, fetch_one).unwrap()
    }

    pub async fn counts(&self) -> (i64, i64, i64, i64) {
        let pool = &self.host.pool;
        (
            rows(pool, "profiles").await,
            rows(pool, "hosted_identity_links").await,
            rows(pool, "passkeys").await,
            rows(pool, "browser_sessions").await,
        )
    }

    pub async fn expire_code(&self, code: &str) {
        let update = Query::update()
            .table("join_codes")
            .value("expires_at", DateTime::<Utc>::UNIX_EPOCH)
            .and_where(Expr::col("code_hash").eq(profiles::code_hash(code)))
            .take();
        query_pool!(&self.host.pool, update, query_with, execute).unwrap();
    }

    pub async fn break_outcome_store(&self, broken: bool) {
        let command = if broken {
            "alter table hosted_approval_outcomes rename to unavailable_outcomes"
        } else {
            "alter table unavailable_outcomes rename to hosted_approval_outcomes"
        };
        match &self.host.pool {
            Pool::Sqlite(db) => sqlx::query(command)
                .execute(db)
                .await
                .unwrap()
                .rows_affected(),
            Pool::Postgres(db) => sqlx::query(command)
                .execute(db)
                .await
                .unwrap()
                .rows_affected(),
        };
    }
}

pub(super) async fn rows(pool: &Pool, table: &'static str) -> i64 {
    let select = Query::select()
        .expr(Func::count(Expr::val(1)))
        .from(table)
        .take();
    query_pool!(pool, select, query_scalar_with, fetch_one).unwrap()
}

pub(super) async fn wait_for_block(
    pool: &sqlx::PgPool,
    blocker: i32,
) -> Result<(), tokio::time::error::Elapsed> {
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            let blocked: bool = sqlx::query_scalar(
                "select exists (select 1 from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid)))",
            )
            .bind(blocker)
            .fetch_one(pool)
            .await
            .unwrap();
            if blocked {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
}

pub(super) fn cookie(value: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert("cookie", value.split(';').next().unwrap().parse().unwrap());
    headers
}
