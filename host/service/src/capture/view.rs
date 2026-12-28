//! Read-only metadata is never accepted back as a grant or policy edit.

mod display;
pub(super) use display::{Named, display};

use chrono::{DateTime, Utc};
use prism3d_contracts::observations::{
    capture_v1::{
        Change, Configuration, Effective, Eligibility, Origin, Phase, Preset, Purpose, Required,
        RuleImpact, RuleInput, Sampling, keys::SeriesKey, retention,
    },
    measurements_v1::{BindingScope, Resource, Series},
};
use prism3d_contracts::{
    observations::capture_v1::archives::{self, Rule, Target as ArchiveTarget},
    storage::objects_v1::policies::Choice,
};
use serde::Serialize;
use uuid::Uuid;

use super::{
    Offer,
    edit::{Cell, Edit, Mode, State, Use, cells},
};
mod bounds;
use bounds::{Bounds, BoundsChange};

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
struct Value {
    #[serde(with = "Mode")]
    sampling: Sampling,
    origin: Origin,
}

impl From<Effective> for Value {
    fn from(value: Effective) -> Self {
        Self {
            sampling: value.sampling,
            origin: value.origin,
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
    offer: Offer,
) -> impl Iterator<Item = (Phase, Purpose, Effective)> {
    offer.phases().flat_map(move |phase| {
        offer
            .purposes()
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
    retention: Bounds,
    phase: PhaseName,
    bindings: Vec<Binding>,
    effective: Vec<Setting>,
    rules: Vec<Input>,
}

#[derive(Serialize)]
struct Eligible {
    target: ArchiveTarget,
    channel: archives::Channel,
}

#[derive(Serialize)]
struct Options {
    max_records: u32,
    max_channels: usize,
    max_retention_days: u16,
    policies: Vec<Choice>,
    channels: Vec<Eligible>,
}

#[derive(Serialize)]
pub(super) struct View {
    edit: Edit,
    retention_options: retention::Options,
    phases: Vec<PhaseName>,
    purposes: Vec<PurposeName>,
    presets: Vec<Template>,
    channels: Vec<Channel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    archive_options: Option<Options>,
}

impl View {
    pub(super) fn new(view: archives::Overview, offer: Offer) -> Self {
        let snapshot = view.capture;
        let archive_options = view.policies.map(|policies| Options {
            max_records: archives::MAX_RECORDS,
            max_channels: archives::MAX_CHANNELS,
            max_retention_days: u16::MAX,
            policies,
            channels: snapshot
                .channels
                .iter()
                .flat_map(|c| &c.bindings)
                .filter_map(|&scope| {
                    Some(Eligible {
                        target: scope.resource.into(),
                        channel: archives::Channel::for_scope(scope)?,
                    })
                })
                .collect(),
        });
        let channels = snapshot
            .channels
            .into_iter()
            .map(|channel| Channel {
                series: channel.series.into(),
                retention: Bounds::new(channel.retention, offer),
                phase: PhaseName(channel.phase),
                bindings: channel.bindings.into_iter().map(Binding::from).collect(),
                effective: effective(&snapshot.settings.configuration, channel.series, offer)
                    .map(Setting::from)
                    .collect(),
                rules: channel.rules.into_iter().map(Input::from).collect(),
            })
            .collect();
        Self {
            archive_options,
            retention_options: snapshot.retention_options,
            edit: Edit::new(snapshot.settings, view.archives),
            phases: offer.phases().map(PhaseName).collect(),
            purposes: offer.purposes().map(PurposeName).collect(),
            presets: [
                ("monitoring_only", Preset::MonitoringOnly),
                ("diagnostics", Preset::Diagnostics),
                ("full_archival", Preset::FullArchival),
            ]
            .into_iter()
            .map(|(name, preset)| {
                let mut schedule = preset.schedule();
                schedule.retain(|&(phase, purpose), _| offer.cell(phase, purpose));
                Template {
                    name,
                    schedule: cells(schedule),
                }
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
    #[serde(skip_serializing_if = "Option::is_none")]
    retention: Option<BoundsChange>,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    archives: Option<ArchiveChanges>,
}

#[derive(Serialize)]
struct ArchiveChanges {
    before: Vec<Rule>,
    after: Vec<Rule>,
    assigned_before: Vec<ArchiveTarget>,
    assigned_after: Vec<ArchiveTarget>,
}

fn assigned(config: &Configuration, rules: &[Rule]) -> Vec<ArchiveTarget> {
    rules
        .iter()
        .filter(|rule| rule.assigned(config))
        .map(|rule| rule.target)
        .collect()
}

impl Preview {
    pub(super) fn new(view: archives::Overview, proposed: archives::Edit, offer: Offer) -> Self {
        let snapshot = view.capture;
        let mut preserved = Vec::new();
        for channel in snapshot.channels {
            let series = channel.series;
            let unchanged = effective(&snapshot.settings.configuration, series, offer).filter(
                |&(phase, purpose, before)| {
                    matches!(before.origin, Origin::Device | Origin::Series)
                        && proposed
                            .settings
                            .configuration
                            .resolve(series, phase, purpose)
                            == before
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
                retention: impact
                    .retention
                    .map(|change| BoundsChange::new(change, offer)),
                bindings: impact.bindings.into_iter().map(Binding::from).collect(),
                changes: impact.changes.into_iter().map(Difference::from).collect(),
            })
            .collect();
        let before = view.archives;
        let mut after = proposed.archives.unwrap_or_else(|| before.clone());
        after.retain(|rule| offer.target(rule.target));
        let assigned_before = assigned(&snapshot.settings.configuration, &before);
        let assigned_after = assigned(&proposed.settings.configuration, &after);
        let archives =
            (after != before || assigned_before != assigned_after).then_some(ArchiveChanges {
                after,
                before,
                assigned_before,
                assigned_after,
            });
        Self {
            revision: snapshot.settings.revision.into(),
            impacts,
            preserved,
            archives,
        }
    }
}
