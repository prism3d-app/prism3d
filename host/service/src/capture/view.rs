//! Read-only metadata is never accepted back as a grant or policy edit.

use chrono::{DateTime, Utc};
use prism3d_contracts::observations::{
    capture_v1::{
        Change, Configuration, Effective, Eligibility, Origin, Overview, PHASES, PURPOSES, Phase,
        Preset, Purpose, Required, RuleImpact, RuleInput, Sampling, Settings,
    },
    measurements_v1::{BindingScope, Resource, Series},
};
use serde::Serialize;
use uuid::Uuid;

use super::edit::{Cell, Edit, Mode, SeriesKey, State, Use, cells};

#[derive(Serialize)]
struct PhaseName(#[serde(with = "State")] Phase);

#[derive(Serialize)]
struct PurposeName(#[serde(with = "Use")] Purpose);

#[derive(Serialize)]
struct Template {
    name: &'static str,
    schedule: Vec<Cell>,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum Target {
    Machine(Uuid),
    Place(Uuid),
}

#[derive(Serialize)]
struct Binding {
    resource: Target,
    revision: Uuid,
    from: DateTime<Utc>,
    until: Option<DateTime<Utc>>,
}

impl From<BindingScope> for Binding {
    fn from(scope: BindingScope) -> Self {
        Self {
            resource: match scope.resource {
                Resource::Machine(id) => Target::Machine(id.into()),
                Resource::Place(id) => Target::Place(id.into()),
            },
            revision: scope.revision.into(),
            from: scope.from,
            until: scope.until,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum Source {
    Workshop,
    Profile(Uuid),
    Device,
    Series,
}

#[derive(Serialize)]
struct Value {
    #[serde(with = "Mode")]
    sampling: Sampling,
    origin: Source,
}

impl From<Effective> for Value {
    fn from(value: Effective) -> Self {
        Self {
            sampling: value.sampling,
            origin: match value.origin {
                Origin::Workshop => Source::Workshop,
                Origin::Profile(id) => Source::Profile(id.into()),
                Origin::Device => Source::Device,
                Origin::Series => Source::Series,
            },
        }
    }
}

#[derive(Serialize)]
struct Setting {
    phase: PhaseName,
    purpose: PurposeName,
    #[serde(flatten)]
    value: Value,
}

impl From<(Phase, Purpose, Effective)> for Setting {
    fn from((phase, purpose, value): (Phase, Purpose, Effective)) -> Self {
        Self {
            phase: PhaseName(phase),
            purpose: PurposeName(purpose),
            value: value.into(),
        }
    }
}

fn effective(
    config: &Configuration,
    series: Series,
) -> impl Iterator<Item = (Phase, Purpose, Effective)> {
    PHASES.into_iter().flat_map(move |phase| {
        PURPOSES
            .into_iter()
            .map(move |purpose| (phase, purpose, config.resolve(series, phase, purpose)))
    })
}

#[derive(Serialize)]
#[serde(remote = "Eligibility", rename_all = "snake_case")]
enum Status {
    Disabled,
    TooCoarse,
    Sufficient,
}

#[derive(Serialize)]
#[serde(remote = "Required", rename_all = "snake_case")]
enum Detail {
    EveryReading,
    EveryChange,
    IntervalSeconds(std::num::NonZeroU32),
}

#[derive(Serialize)]
struct Input {
    binding: Binding,
    rule: Uuid,
    #[serde(with = "Detail")]
    required: Required,
    #[serde(with = "Status")]
    eligibility: Eligibility,
    interrupted: bool,
}

impl From<RuleInput> for Input {
    fn from(input: RuleInput) -> Self {
        Self {
            binding: input.binding.into(),
            rule: input.requirement.rule.into(),
            required: input.requirement.detail,
            eligibility: input.eligibility,
            interrupted: input.interrupted,
        }
    }
}

#[derive(Serialize)]
struct Channel {
    series: SeriesKey,
    phase: PhaseName,
    bindings: Vec<Binding>,
    effective: Vec<Setting>,
    rules: Vec<Input>,
}

#[derive(Serialize)]
pub(super) struct View {
    edit: Edit,
    phases: Vec<PhaseName>,
    purposes: Vec<PurposeName>,
    presets: Vec<Template>,
    channels: Vec<Channel>,
}

impl From<Overview> for View {
    fn from(snapshot: Overview) -> Self {
        let channels = snapshot
            .channels
            .into_iter()
            .map(|channel| Channel {
                series: channel.series.into(),
                phase: PhaseName(channel.phase),
                bindings: channel.bindings.into_iter().map(Binding::from).collect(),
                effective: effective(&snapshot.settings.configuration, channel.series)
                    .map(Setting::from)
                    .collect(),
                rules: channel.rules.into_iter().map(Input::from).collect(),
            })
            .collect();
        Self {
            edit: snapshot.settings.into(),
            phases: PHASES.into_iter().map(PhaseName).collect(),
            purposes: PURPOSES.into_iter().map(PurposeName).collect(),
            presets: [
                ("monitoring_only", Preset::MonitoringOnly),
                ("diagnostics", Preset::Diagnostics),
                ("full_archival", Preset::FullArchival),
            ]
            .into_iter()
            .map(|(name, preset)| Template {
                name,
                schedule: cells(preset.schedule()),
            })
            .collect(),
            channels,
        }
    }
}

#[derive(Serialize)]
struct AffectedRule {
    binding: Binding,
    rule: Uuid,
    #[serde(with = "Status")]
    before: Eligibility,
    #[serde(with = "Status")]
    after: Eligibility,
}

impl From<RuleImpact> for AffectedRule {
    fn from(impact: RuleImpact) -> Self {
        Self {
            binding: impact.binding.into(),
            rule: impact.rule.into(),
            before: impact.before,
            after: impact.after,
        }
    }
}

#[derive(Serialize)]
struct Difference {
    phase: PhaseName,
    purpose: PurposeName,
    before: Value,
    after: Value,
    rules: Vec<AffectedRule>,
}

impl From<Change> for Difference {
    fn from(change: Change) -> Self {
        Self {
            phase: PhaseName(change.phase),
            purpose: PurposeName(change.purpose),
            before: change.before.into(),
            after: change.after.into(),
            rules: change.rules.into_iter().map(AffectedRule::from).collect(),
        }
    }
}

#[derive(Serialize)]
struct Affected {
    series: SeriesKey,
    bindings: Vec<Binding>,
    changes: Vec<Difference>,
}

#[derive(Serialize)]
struct Preserved {
    series: SeriesKey,
    #[serde(flatten)]
    setting: Setting,
}

#[derive(Serialize)]
pub(super) struct Preview {
    revision: Uuid,
    impacts: Vec<Affected>,
    preserved: Vec<Preserved>,
}

impl Preview {
    pub(super) fn new(snapshot: Overview, proposed: &Settings) -> Self {
        let mut preserved = Vec::new();
        for channel in snapshot.channels {
            let series = channel.series;
            let unchanged = effective(&snapshot.settings.configuration, series).filter(
                |&(phase, purpose, before)| {
                    matches!(before.origin, Origin::Device | Origin::Series)
                        && proposed.configuration.resolve(series, phase, purpose) == before
                },
            );
            preserved.extend(unchanged.map(|cell| Preserved {
                series: series.into(),
                setting: cell.into(),
            }));
        }
        let impacts = snapshot
            .impacts
            .into_iter()
            .map(|impact| Affected {
                series: impact.series.into(),
                bindings: impact.bindings.into_iter().map(Binding::from).collect(),
                changes: impact.changes.into_iter().map(Difference::from).collect(),
            })
            .collect();
        Self {
            revision: snapshot.settings.revision.into(),
            impacts,
            preserved,
        }
    }
}
