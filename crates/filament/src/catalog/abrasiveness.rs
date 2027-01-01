//! The published wear evidence for a color. Filament does not classify materials itself.

use rusqlite::{OptionalExtension, Row};

use super::read::{RESOLVE, malformed};
use super::{Catalog, Error, Source};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ColorAbrasiveness {
    /// The catalog's own color ID, not the alias used for the lookup.
    pub color_id: String,
    pub catalog_version: String,
    /// No published answer for this color. This is not a negative answer.
    pub evidence: Option<Abrasiveness>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Abrasiveness {
    pub abrasive: bool,
    pub basis: AbrasivenessBasis,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AbrasivenessBasis {
    /// A maker or an open database. The source identifies which.
    Sourced {
        source: Source,
        url: Option<String>,
        quote: Option<String>,
    },
    /// An expected result under a named, versioned catalog rule.
    Rule { rule: String },
}

impl Catalog {
    /// Resolve a color and read its published abrasiveness evidence. `Ok(None)` means the
    /// catalog does not resolve this ID; a resolved color can still have no evidence.
    pub fn abrasiveness(&self, id: &str) -> Result<Option<ColorAbrasiveness>, Error> {
        let Some(version) = self.version() else {
            return Ok(None);
        };
        Ok(self
            .db()
            .query_row(
                &format!(
                    "select c.id, a.abrasive, a.basis, a.source, a.rule, a.url, a.quote \
                     from colors c left join color_abrasiveness a on a.color_id = c.id \
                     where c.id = {RESOLVE}"
                ),
                [id],
                |row| {
                    Ok(ColorAbrasiveness {
                        color_id: row.get("id")?,
                        catalog_version: version.to_owned(),
                        evidence: evidence(row)?,
                    })
                },
            )
            .optional()?)
    }
}

fn evidence(row: &Row<'_>) -> rusqlite::Result<Option<Abrasiveness>> {
    let abrasive = match row.get::<_, Option<i64>>("abrasive")? {
        None => return Ok(None),
        Some(0) => false,
        Some(1) => true,
        Some(other) => return Err(malformed(row, "abrasive", format!("invalid value {other}"))),
    };
    let basis: String = row.get("basis")?;
    let source: Option<String> = row.get("source")?;
    let rule: Option<String> = row.get("rule")?;
    let url: Option<String> = row.get("url")?;
    let quote: Option<String> = row.get("quote")?;
    let basis = match (basis.as_str(), source.as_deref(), rule) {
        ("rule", None, Some(rule)) if valid_rule(&rule) && url.is_none() && quote.is_none() => {
            AbrasivenessBasis::Rule { rule }
        }
        ("maker", Some("maker"), None) => AbrasivenessBasis::Sourced {
            source: Source::MakerDataSheet,
            url,
            quote,
        },
        ("database", Some(id), None) => {
            let Some(source @ (Source::OpenFilamentDatabase | Source::OpenPrintTag)) =
                Source::from_id(id)
            else {
                return Err(malformed(
                    row,
                    "source",
                    format!("invalid database source {id:?}"),
                ));
            };
            AbrasivenessBasis::Sourced { source, url, quote }
        }
        _ => {
            return Err(malformed(
                row,
                "basis",
                format!("invalid provenance for {basis:?}"),
            ));
        }
    };
    Ok(Some(Abrasiveness { abrasive, basis }))
}

fn valid_rule(rule: &str) -> bool {
    rule.rsplit_once('/')
        .is_some_and(|(id, version)| !id.trim().is_empty() && !version.trim().is_empty())
}
