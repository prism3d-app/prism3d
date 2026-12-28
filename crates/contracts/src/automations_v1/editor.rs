//! Interactive editor contract. The caller, evidence and installed choices
//! come from trusted release ports, never from the submitted draft.

use serde::{Deserialize, Serialize};

use super::{
    Binding, Destination, Error, Evaluation, Machine, Metric, Mode, Operation, Place, Problem,
    Resource, Revision, Rule, RuleId, Run, Status,
};
use crate::host::automation_access_v1::AdminHold;

/// A single exact, named installation capability. Labels must be safe for
/// display: never supply provider addresses, topics or personal payloads.
#[derive(Serialize)]
pub struct Choice<T> {
    pub value: T,
    pub label: String,
    pub problem: Option<Problem>,
}

/// The binding revision, not a provider channel or its current reading.
#[derive(PartialEq, Eq, Serialize)]
pub struct Reading {
    pub resource: Resource,
    pub binding: Binding,
    pub metric: Metric,
}

/// Current choices visible to this administrator in this product.
#[derive(Default, Serialize)]
pub struct Choices {
    pub jobs: Vec<Choice<Machine>>,
    pub drying: Vec<Choice<Place>>,
    pub readings: Vec<Choice<Reading>>,
    pub destinations: Vec<Choice<Destination>>,
}

/// Release-owned discovery. Check resource access and keep unavailable
/// choices distinct from omitted capabilities. This conveys no grants.
pub trait Catalog: Send + Sync {
    /// # Errors
    /// Refuse an unavailable catalog rather than inventing an empty one.
    fn choices<'a>(&'a self, permission: &'a AdminHold) -> Operation<'a, Choices>;
}

/// Draft identity is stable across preview and save for rule-scoped capture.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Draft {
    pub id: RuleId,
    pub expected: Option<Revision>,
    pub name: String,
    pub rule: Rule,
}

impl Draft {
    /// Validate the editor envelope separately from owner capability checks.
    /// # Errors
    /// Refuse malformed labels or attempts to combine editing and enablement.
    pub fn validate(&self) -> Result<(), Error> {
        // A short administrative label, never a notification body.
        const MAX_NAME: usize = 80;
        if self.id.0.is_nil()
            || self.rule.mode != Mode::Disabled
            || self.name.trim().is_empty()
            || self.name.chars().count() > MAX_NAME
            || self.name.chars().any(char::is_control)
        {
            return Err(Error::Invalid);
        }
        Ok(())
    }
}

/// A mode change or deletion operates only on the stored configuration.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub enum Request {
    List,
    History,
    Validate(Draft),
    Preview(Draft),
    Save(Draft),
    SetMode {
        id: RuleId,
        expected: Revision,
        mode: Mode,
    },
    Delete {
        id: RuleId,
        expected: Revision,
    },
}

/// Names are for administration only, never sent to a destination.
#[derive(Serialize)]
pub struct Entry {
    pub name: String,
    pub status: Status,
}

/// No time, name, target or result accompanies a restricted entry.
#[derive(Serialize)]
pub enum Explanation {
    Restricted,
    Visible { name: String, run: Box<Run> },
}

/// Explicit acknowledgement. The browser reloads after any change.
#[derive(Serialize)]
pub enum Reply {
    List { choices: Choices, rules: Vec<Entry> },
    History(Vec<Explanation>),
    Valid,
    PreviewUnavailable,
    Preview(Vec<Evaluation>),
    Changed,
}
