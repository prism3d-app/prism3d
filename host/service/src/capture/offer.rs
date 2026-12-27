//! Capture capabilities selected by the installation, never by the requester.

use std::collections::HashSet;

use prism3d_contracts::observations::{
    capture_v1::{
        Channel, Configuration, Device, Impact, PHASES, PURPOSES, Phase, Purpose, Sampling,
        Schedule,
        archives::{Edit, Overview, Target},
        retention,
    },
    measurements_v1::BindingScope,
};

use super::Failure;

/// The release binds exactly one offer to its recorder and Settings mount.
/// A missing mount and a temporarily unavailable recorder are not offers.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Offer {
    Workshop,
    Printers,
    Filament,
}

impl Offer {
    pub(super) fn phases(self) -> impl Iterator<Item = Phase> {
        PHASES.into_iter().filter(move |&phase| self.phase(phase))
    }

    pub(super) fn purposes(self) -> impl Iterator<Item = Purpose> {
        PURPOSES
            .into_iter()
            .filter(move |&purpose| self.purpose(purpose))
    }

    fn phase(self, phase: Phase) -> bool {
        self != Self::Filament || phase == Phase::Idle
    }

    pub(super) fn purpose(self, purpose: Purpose) -> bool {
        !matches!(
            (self, purpose),
            (Self::Printers, Purpose::Detector) | (Self::Filament, Purpose::PreEvent)
        )
    }

    pub(super) fn cell(self, phase: Phase, purpose: Purpose) -> bool {
        self.phase(phase) && self.purpose(purpose)
    }

    pub(super) fn target(self, target: Target) -> bool {
        match self {
            Self::Workshop => true,
            Self::Printers => matches!(target, Target::Machine(_)),
            Self::Filament => matches!(target, Target::Place(_)),
        }
    }

    fn binding(self, scope: &BindingScope) -> bool {
        self.target(scope.resource.into())
    }

    fn offered(self, channel: &Channel) -> bool {
        self.phase(channel.phase) && channel.bindings.iter().any(|scope| self.binding(scope))
    }

    // Apply the same binding projection to GET and preview. A single meter can
    // have both a Machine and a Place consumer, each with its own requirements.
    pub(super) fn project(self, mut view: Overview) -> Overview {
        if self == Self::Workshop {
            return view;
        }
        view.archives.retain(|rule| self.target(rule.target));
        view.capture.channels.retain_mut(|channel| {
            if !self.offered(channel) {
                return false;
            }
            channel.bindings.retain(|scope| self.binding(scope));
            channel
                .rules
                .retain(|input| self.purpose(Purpose::Detector) && self.binding(&input.binding));
            true
        });
        for impact in &mut view.capture.impacts {
            impact.bindings.retain(|scope| self.binding(scope));
            for change in &mut impact.changes {
                change.rules.retain(|input| self.binding(&input.binding));
            }
        }
        view
    }

    // Only the offered targets belong to the browser's replacement list.
    // Restore the remainder from this revision, never from a later one.
    pub(super) fn complete_archives(
        self,
        edit: &mut Edit,
        mut saved: Overview,
    ) -> Result<(), Failure> {
        if edit.settings.revision != saved.capture.settings.revision {
            return Err(Failure::Changed);
        }
        if let Some(rules) = &mut edit.archives {
            if rules.iter().any(|rule| !self.target(rule.target)) {
                return Err(Failure::Invalid);
            }
            saved.archives.retain(|rule| !self.target(rule.target));
            rules.extend(saved.archives);
        }
        Ok(())
    }

    /// A full edit must round-trip unsupported settings unchanged. Checking
    /// only impacts would miss inactive overrides and unassigned profiles.
    pub(super) fn verify(self, current: &Overview, edit: &Edit) -> Result<(), Failure> {
        let before = &current.capture.settings.configuration;
        let after = &edit.settings.configuration;
        if !self.same_restricted_cells(before, after)
            || (!self.purpose(Purpose::PreEvent)
                && !same_buffers(&before.retention, &after.retention))
            || current.archives.iter().any(|rule| {
                !self.target(rule.target) && rule.assigned(before) != rule.assigned(after)
            })
        {
            return Err(Failure::Invalid);
        }
        // Reassignment can also change a setting indirectly, without editing
        // a single schedule cell. Never hide such a change in a preview.
        self.verify_registrations(current, after)?;
        if !current
            .capture
            .impacts
            .iter()
            .all(|row| self.can_preview(row))
        {
            return Err(Failure::Invalid);
        }
        Ok(())
    }

    fn can_preview(self, impact: &Impact) -> bool {
        let buffer_changes = impact
            .retention
            .as_ref()
            .is_some_and(|r| r.before.pre_event != r.after.pre_event);
        (!buffer_changes || self.purpose(Purpose::PreEvent))
            && impact
                .changes
                .iter()
                .all(|change| self.cell(change.phase, change.purpose))
    }

    // An assignment to an empty profile or an override masked by a more
    // specific choice can have no impact today, yet change future capture.
    fn verify_registrations(
        self,
        current: &Overview,
        after: &Configuration,
    ) -> Result<(), Failure> {
        let before = &current.capture.settings.configuration;
        let channels = &current.capture.channels;
        if channels.iter().all(|channel| self.offered(channel)) {
            return Ok(());
        }
        let visible: HashSet<_> = channels
            .iter()
            .filter(|c| self.offered(c))
            .map(|c| c.series)
            .collect();
        let devices: HashSet<_> = visible.iter().copied().map(Device::from).collect();
        for channel in channels.iter().filter(|c| !visible.contains(&c.series)) {
            let series = channel.series;
            let device = Device::from(series);
            if before.series.get(&series) != after.series.get(&series) {
                return Err(Failure::Invalid);
            }
            let changed = before.assignments.get(&device) != after.assignments.get(&device)
                || before.devices.get(&device) != after.devices.get(&device);
            if changed && !devices.contains(&device) {
                return Err(Failure::Invalid);
            }
        }
        if current
            .capture
            .impacts
            .iter()
            .any(|impact| !visible.contains(&impact.series))
        {
            return Err(Failure::Invalid);
        }
        Ok(())
    }

    fn same_restricted_cells(self, before: &Configuration, after: &Configuration) -> bool {
        let empty = Schedule::new();
        let unchanged = |left: Option<&Schedule>, right: Option<&Schedule>| {
            self.restricted(left.unwrap_or(&empty))
                .eq(self.restricted(right.unwrap_or(&empty)))
        };
        self.restricted(&before.workshop)
            .eq(self.restricted(&after.workshop))
            && before
                .profiles
                .keys()
                .chain(after.profiles.keys())
                .all(|key| {
                    unchanged(
                        before.profiles.get(key).map(|p| &p.schedule),
                        after.profiles.get(key).map(|p| &p.schedule),
                    )
                })
            && before
                .devices
                .keys()
                .chain(after.devices.keys())
                .all(|key| unchanged(before.devices.get(key), after.devices.get(key)))
            && before
                .series
                .keys()
                .chain(after.series.keys())
                .all(|key| unchanged(before.series.get(key), after.series.get(key)))
    }

    fn restricted(
        self,
        schedule: &Schedule,
    ) -> impl Iterator<Item = (&(Phase, Purpose), &Sampling)> {
        schedule
            .iter()
            .filter(move |((phase, purpose), _)| !self.cell(*phase, *purpose))
    }
}

fn same_buffers(before: &retention::Rules, after: &retention::Rules) -> bool {
    let buffer =
        |rules: &retention::Rules, target| rules.get(target).and_then(|rule| rule.pre_event);
    before
        .entries()
        .iter()
        .chain(after.entries())
        .all(|rule| buffer(before, rule.target) == buffer(after, rule.target))
}
