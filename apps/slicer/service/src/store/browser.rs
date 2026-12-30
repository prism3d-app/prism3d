use super::{BROWSER_ENGINES, Store};
use crate::{Error, ports::Owner};
use sea_query::{Expr, ExprTrait, OnConflict, Query};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// A bounded personal preference, not a list of installed or authorized engines.
#[derive(Default, Deserialize, Serialize)]
#[serde(try_from = "Vec<String>")]
pub(crate) struct Enabled(Vec<String>);

impl TryFrom<Vec<String>> for Enabled {
    type Error = &'static str;

    fn try_from(mut ids: Vec<String>) -> Result<Self, Self::Error> {
        // Allow unavailable and future distributions, but only SDK protocol-1 identifiers.
        const MAX_DISTRIBUTIONS: usize = 64;
        if ids.len() > MAX_DISTRIBUTIONS || !ids.iter().all(|id| valid_id(id)) {
            return Err("invalid browser distribution");
        }
        ids.sort_unstable();
        if ids.windows(2).any(|pair| pair.first() == pair.last()) {
            return Err("duplicate browser distribution");
        }
        Ok(Self(ids))
    }
}

fn valid_id(id: &str) -> bool {
    id.len() <= 128
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

impl Store {
    pub(crate) async fn browser_engines(&self, owner: Owner) -> Result<(Uuid, Enabled), Error> {
        let query = Query::select()
            .columns(["revision", "enabled"])
            .from(BROWSER_ENGINES)
            .and_where(Expr::col("owner").eq(owner.0))
            .take();
        let row: Option<(Uuid, String)> = backend!(self, |db, builder| {
            fetch!(db, builder, query, fetch_optional)
        });
        match row {
            Some((revision, text)) => Ok((revision, serde_json::from_str(&text)?)),
            None => Ok((Uuid::nil(), Enabled::default())),
        }
    }

    // An empty selection still retains its revision. A stale first write from another
    // device must not resurrect engines the user has since disabled.
    pub(crate) async fn save_browser_engines(
        &self,
        owner: Owner,
        expected: Uuid,
        enabled: &Enabled,
    ) -> Result<Option<Uuid>, Error> {
        let revision = Uuid::new_v4();
        let text = serde_json::to_string(enabled)?;
        let changed = if expected.is_nil() {
            let insert = Query::insert()
                .into_table(BROWSER_ENGINES)
                .columns(["owner", "revision", "enabled"])
                .values_panic([owner.0.into(), revision.into(), text.into()])
                .on_conflict(OnConflict::column("owner").do_nothing().to_owned())
                .take();
            backend!(self, |db, builder| { execute!(db, builder, insert) })
        } else {
            let update = Query::update()
                .table(BROWSER_ENGINES)
                .value("revision", revision)
                .value("enabled", text)
                .and_where(Expr::col("owner").eq(owner.0))
                .and_where(Expr::col("revision").eq(expected))
                .take();
            backend!(self, |db, builder| { execute!(db, builder, update) })
        };
        Ok((changed == 1).then_some(revision))
    }
}
