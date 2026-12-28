use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    sync::Arc,
};

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::observations::{
    capture_v1::{
        Configuration, Consumer, Eligibility, PURPOSES, Phase, Purpose, RuleInput, Sampling,
        recovery::Window, retention::Buffer,
    },
    measurements_v1::{
        Observation, ProducerAccess, ProducerGrant, Reading, Series, TimeRange, WriteError,
    },
};

/// Destinations selected for this input. Empty means no recording, not
/// unavailable live status. The pre-event buffer is maintained by the owner.
pub type Selection = BTreeSet<Purpose>;

#[derive(Clone)]
pub(super) struct Stream {
    pub access: Arc<ProducerAccess>,
    pub window: Arc<Window>,
    pub consumers: Arc<[Consumer]>,
    pub phase: Phase,
    pub registered_at: DateTime<Utc>,
    // Earliest effective time for the next control change. Not a lower
    // bound on observation times: late inputs still use each slot's window.
    pub watermark: DateTime<Utc>,
    pub buffer: Arc<VecDeque<Observation>>,
    bounds: Buffer,
    // A longer window must not readmit old evidence from a late batch.
    floor: DateTime<Utc>,
    ordered: bool,
    // A full ring can still cover the requested prefix.
    pub evictions: Omissions,
    pub rules: Vec<RuleInput>,
    slots: BTreeMap<Purpose, Slot>,
}

impl Stream {
    pub fn new(
        access: ProducerAccess,
        consumers: Vec<Consumer>,
        phase: Phase,
        at: DateTime<Utc>,
        bounds: Buffer,
    ) -> Self {
        let mut rules = Vec::new();
        for consumer in &consumers {
            for &requirement in &consumer.requirements {
                rules.push(RuleInput {
                    binding: consumer.scope,
                    requirement,
                    eligibility: Eligibility::Disabled,
                    interrupted: false,
                });
            }
        }
        Self {
            access: Arc::new(access),
            window: Arc::new(Window(uuid::Uuid::new_v4())),
            consumers: consumers.into(),
            phase,
            registered_at: at,
            watermark: at,
            buffer: Arc::default(),
            bounds,
            floor: at,
            ordered: true,
            evictions: Omissions::default(),
            rules,
            slots: BTreeMap::new(),
        }
    }

    // Only a recovery reader can retain a window outside the recorder.
    // Check before staging a clone: exclusive recorder access prevents
    // another reader from acquiring it until the mutation has settled.
    pub fn check_write(&mut self) -> Result<(), WriteError> {
        Arc::get_mut(&mut self.window).ok_or(WriteError::Unavailable)?;
        Ok(())
    }

    pub fn check_transition(
        &mut self,
        grant: &ProducerGrant,
        series: Series,
        at: DateTime<Utc>,
    ) -> Result<(), WriteError> {
        self.access.authorize(grant, series)?;
        if at < self.watermark {
            return Err(WriteError::Conflict);
        }
        self.check_write()
    }

    pub fn configure(
        &mut self,
        series: Series,
        config: &Configuration,
        phase: Phase,
        at: DateTime<Utc>,
    ) {
        self.phase = phase;
        self.watermark = at;
        self.trim(at);
        for purpose in PURPOSES {
            let mode = config.resolve(series, phase, purpose).sampling;
            let slot = self
                .slots
                .entry(purpose)
                .or_insert_with(|| Slot::new(mode, at));
            if slot.mode != mode {
                // An unrelated edit must not reset an interval or cause a
                // repeated unchanged reading to be retained.
                slot.mode = mode;
                slot.since = at;
                slot.baseline = Baseline::default();
            }
            slot.interrupted |= mode == Sampling::Off;
            if purpose == Purpose::Detector {
                self.update_rules(mode);
            }
        }
    }

    fn update_rules(&mut self, mode: Sampling) {
        for rule in &mut self.rules {
            rule.eligibility = rule.requirement.detail.check(mode);
            rule.interrupted |= rule.eligibility != Eligibility::Sufficient;
        }
    }

    pub fn interrupted(&self, purpose: Purpose) -> Option<bool> {
        self.slots.get(&purpose).map(|slot| slot.interrupted)
    }

    pub(super) fn skipped(
        &self,
        purpose: Purpose,
        over: TimeRange,
    ) -> Option<crate::archive::GapReason> {
        self.slots
            .get(&purpose)?
            .skips
            .loss(over, crate::archive::GapReason::Sampled)
    }

    pub fn select(&mut self, input: Observation) -> Selection {
        let selected = self.decide(input);
        self.buffer_selected(input, &selected);
        selected
    }

    pub fn decide(&mut self, input: Observation) -> Selection {
        let mut selected = Selection::new();
        for (&purpose, slot) in &mut self.slots {
            let decision = slot.decide(input);
            slot.interrupted |=
                decision.lost.is_some() || (!decision.keep && purpose == Purpose::Archive);
            if decision.keep {
                selected.insert(purpose);
                self.watermark = self.watermark.max(input.observed_at);
            }
            if purpose == Purpose::Detector
                && let Some(lost) = decision.lost
            {
                interrupt(&mut self.rules, lost);
            }
        }
        selected
    }

    fn record_skips(&mut self, at: DateTime<Utc>, selected: &Selection) {
        // Update the bounded omission history only after admission, never
        // for a duplicate, failed write or speculative sampler clone.
        for purpose in [Purpose::PreEvent, Purpose::Archive] {
            if let Some(slot) = self.slots.get_mut(&purpose)
                && !selected.contains(&purpose)
                && (slot.mode != Sampling::Off || at < slot.since)
            {
                slot.skips.record(at);
            }
        }
    }

    pub fn resize(&mut self, bounds: Buffer, at: DateTime<Utc>) {
        // Advance under the old policy through the edit, even during silence.
        self.trim(at);
        self.bounds = bounds;
    }

    pub fn cutoff(&self, at: DateTime<Utc>) -> DateTime<Utc> {
        let age = TimeDelta::seconds(self.bounds.seconds.get().into());
        at.checked_sub_signed(age)
            .map_or(self.floor, |t| self.floor.max(t))
    }

    fn remove_expired(&mut self) {
        let mut previous = None;
        self.ordered = true;
        Arc::make_mut(&mut self.buffer).retain(|row| {
            if row.observed_at < self.floor {
                self.evictions.record(row.observed_at);
                return false;
            }
            self.ordered &= previous
                .replace(row.observed_at)
                .is_none_or(|at| at <= row.observed_at);
            true
        });
    }

    fn trim(&mut self, at: DateTime<Utc>) {
        self.floor = self.cutoff(at);
        // Reject late, already expired inputs at the normal sampling
        // boundary, before they can change a baseline or evict a newer row.
        if let Some(slot) = self.slots.get_mut(&Purpose::PreEvent) {
            slot.since = slot.since.max(self.floor);
        }
        // Ordered streams expire from the front. Late inputs can expire
        // from the middle; keep arrival order for capacity eviction.
        if !self.ordered {
            self.remove_expired();
        }
        let limit = usize::from(self.bounds.max_records.get());
        while self.buffer.len() > limit
            || self
                .buffer
                .front()
                .is_some_and(|r| r.observed_at < self.floor)
        {
            if let Some(row) = Arc::make_mut(&mut self.buffer).pop_front() {
                self.evictions.record(row.observed_at);
            }
        }
    }

    pub fn buffer_selected(&mut self, input: Observation, selected: &Selection) {
        self.record_skips(input.observed_at, selected);
        self.trim(input.observed_at);
        if selected.contains(&Purpose::PreEvent) {
            let buffer = Arc::make_mut(&mut self.buffer);
            self.ordered &= buffer
                .back()
                .is_none_or(|r| r.observed_at <= input.observed_at);
            if buffer.len() == usize::from(self.bounds.max_records.get())
                && let Some(row) = buffer.pop_front()
            {
                self.evictions.record(row.observed_at);
            }
            buffer.push_back(input);
        }
    }
}

/// Track actual event times, not just the newest skip. Retain at most a
/// replay page per purpose; older intervals become uncertain, not complete.
#[derive(Clone, Default)]
pub(super) struct Omissions {
    times: Arc<BTreeSet<DateTime<Utc>>>,
    forgotten: Option<DateTime<Utc>>,
}

impl Omissions {
    fn record(&mut self, at: DateTime<Utc>) {
        let times = Arc::make_mut(&mut self.times);
        times.insert(at);
        if times.len() > crate::archive::MAX_RECORDS {
            self.forgotten = self.forgotten.max(times.pop_first());
        }
    }

    pub(super) fn loss(
        &self,
        over: TimeRange,
        reason: crate::archive::GapReason,
    ) -> Option<crate::archive::GapReason> {
        if self.times.range(over.start()..over.end()).next().is_some() {
            return Some(reason);
        }
        self.forgotten
            .filter(|at| *at >= over.start())
            .map(|_| crate::archive::GapReason::Interrupted)
    }
}

fn interrupt(rules: &mut [RuleInput], lost: DateTime<Utc>) {
    for rule in rules {
        rule.interrupted |= rule.binding.contains(lost);
    }
}

#[derive(Clone)]
struct Slot {
    mode: Sampling,
    since: DateTime<Utc>,
    baseline: Baseline,
    interrupted: bool,
    skips: Omissions,
}

struct Decision {
    keep: bool,
    lost: Option<DateTime<Utc>>,
}

impl Slot {
    fn new(mode: Sampling, since: DateTime<Utc>) -> Self {
        Self {
            mode,
            since,
            baseline: Baseline::default(),
            interrupted: false,
            skips: Omissions::default(),
        }
    }

    fn decide(&mut self, input: Observation) -> Decision {
        if input.observed_at < self.since {
            return Decision {
                keep: false,
                lost: Some(input.observed_at),
            };
        }
        match self.mode {
            Sampling::Off => Decision {
                keep: false,
                lost: None,
            },
            Sampling::Full => Decision {
                keep: true,
                lost: None,
            },
            Sampling::OnChange => self.baseline.sample(input, None),
            Sampling::IntervalSeconds(seconds) => self
                .baseline
                .sample(input, Some(TimeDelta::seconds(i64::from(seconds.get())))),
        }
    }
}

#[derive(Clone, Default)]
struct Baseline {
    newest: Option<(DateTime<Utc>, Reading)>,
    arrival: Option<Reading>,
    skipped: Option<DateTime<Utc>>,
}

impl Baseline {
    // Compare consecutive arrivals inside a delayed batch, but also
    // preserve the first change when event time catches up again.
    fn edge(&self, input: Observation, interval: Option<TimeDelta>) -> bool {
        let changed = |last| match interval {
            None => last != input.reading,
            Some(_) => (last == Reading::Unavailable) != (input.reading == Reading::Unavailable),
        };
        self.arrival.is_none_or(changed)
            || self
                .newest
                .is_some_and(|(time, last)| input.observed_at >= time && changed(last))
    }

    fn sample(&mut self, input: Observation, interval: Option<TimeDelta>) -> Decision {
        let at = input.observed_at;
        let edge = self.edge(input, interval);
        let due = self
            .newest
            .zip(interval)
            .is_some_and(|((time, _), span)| at - time >= span);
        let keep = edge || due;
        self.arrival = Some(input.reading);
        if (keep || interval.is_none()) && self.newest.is_none_or(|(time, _)| at >= time) {
            self.newest = Some((at, input.reading));
        }
        // A late edge may reveal that a previously skipped observation
        // was the recovery. Signal uncertainty; never reconstruct it.
        let lost = self.skipped.filter(|time| edge && at < *time);
        if !keep {
            self.skipped = Some(self.skipped.map_or(at, |time| time.max(at)));
        }
        Decision { keep, lost }
    }
}
