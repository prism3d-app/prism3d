//! Optional Admin-only names, independent of policy and producer authority.

use std::collections::HashMap;

use super::{BindingScope, Caller, Decision, RuleId};

/// Owner-curated display text for one exact binding. Never supply provider
/// locators, addresses, credentials, measurement values or configuration.
pub struct Labels {
    pub scope: BindingScope,
    pub device: Option<String>,
    pub reading: Option<String>,
    pub target: Option<String>,
    pub rules: HashMap<RuleId, String>,
}

/// Keep a short, single-line caption only when the owners that supplied
/// usable names agree. Never let directory iteration order pick a winner.
#[must_use]
pub fn unique_name<'a>(values: impl Iterator<Item = &'a str>) -> Option<String> {
    const MAX_CHARS: usize = 256;
    let mut names = values.map(str::trim).filter(|value| {
        !value.is_empty() && !value.contains(char::is_control) && value.chars().count() <= MAX_CHARS
    });
    let first = names.next()?;
    names.all(|next| next == first).then(|| first.to_owned())
}

/// Release-bound projection of the installed owners' current display names.
/// Return at most one row per scope; omit unknown names, never infer a
/// replacement from a device ID, a previous registration or a matching name.
pub trait Directory: Send + Sync {
    /// Read workshop labels with the same Host authority as the recorder.
    ///
    /// # Errors
    /// Refuse lost authority. Missing metadata is not a permission failure.
    fn names<'a>(&'a self, caller: &'a Caller) -> Decision<'a, Vec<Labels>>;
}
