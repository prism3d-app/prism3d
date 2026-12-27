//! Core's display registry omits the stable entry ID. Bracket a state read
//! with the full registry instead, on the socket that may carry one command.

use std::collections::{HashMap, HashSet};

use serde::Deserialize;
use uuid::Uuid;

use super::{
    Connect, DEADLINE, Error, Socket, SwitchState, VerifiedSwitch, command, switch_entity, timeout,
};
use crate::devices::{Entity, Kind, State};

// In addition to the socket's message limit, cap both joins before building a
// catalog. Never truncate a response: a discarded row could be a second owner.
const MAX_ENTRIES: usize = 16_384;

#[derive(Debug)]
pub enum Failure {
    Provider(Error),
    Ambiguous,
    Changed,
}

impl From<Error> for Failure {
    fn from(error: Error) -> Self {
        Self::Provider(error)
    }
}

#[derive(Deserialize, PartialEq, Eq)]
struct Entry {
    id: Uuid,
    device_id: Option<Uuid>,
    entity_id: String,
    disabled_by: Option<String>,
}

/// A state paired with its registry identity, not its display label.
pub struct Report {
    pub device: Uuid,
    pub channel: Uuid,
    pub last_reported: Option<String>,
    entity: Entity,
}

impl Report {
    fn from_state(entry: Entry, mut state: State) -> Option<Self> {
        let device = entry.device_id?;
        let last_reported = state.last_reported.take();
        let entity = state.into_entity(None)?;
        if device.is_nil()
            || entry.disabled_by.is_some()
            || (entity.kind == Kind::PlugState && !switch_entity(&entity.id))
        {
            return None;
        }
        Some(Self {
            device,
            channel: entry.id,
            last_reported,
            entity,
        })
    }

    #[must_use]
    pub fn kind(&self) -> Kind {
        self.entity.kind
    }

    #[must_use]
    pub fn measurement(&self) -> Option<(f64, String)> {
        self.entity.measurement()
    }

    #[must_use]
    pub fn switch(&self) -> Option<SwitchState> {
        match (self.kind(), self.entity.state.as_str()) {
            (Kind::PlugState, "on") => Some(SwitchState::On),
            (Kind::PlugState, "off") => Some(SwitchState::Off),
            _ => None,
        }
    }
}

pub struct Snapshot {
    socket: Socket,
    reports: HashMap<Uuid, Report>,
    silent: HashSet<(Uuid, Uuid)>,
}

impl Snapshot {
    /// Read only unambiguous, enabled entries with a device and a known role.
    ///
    /// # Errors
    /// Refuses an outage, duplicate identity or ownership change mid-read.
    pub async fn read(connection: &impl Connect) -> Result<Self, Failure> {
        timeout(DEADLINE, async {
            let mut socket = connection.socket().await?;
            let before = registry(&mut socket, 1).await?;
            let states: Vec<State> = command(&mut socket, 2, "get_states").await?;
            let mut after = registry(&mut socket, 3).await?;
            if before != after {
                return Err(Failure::Changed);
            }
            let reports = join(&mut after, states)?;
            let silent = after
                .into_values()
                .filter(|entry| entry.disabled_by.is_none())
                .filter_map(|entry| Some((entry.device_id?, entry.id)))
                .collect();
            Ok(Self {
                socket,
                reports,
                silent,
            })
        })
        .await
        .or(Err(Error::Unreachable))?
    }

    pub fn reports(&self) -> impl Iterator<Item = &Report> {
        self.reports.values()
    }

    /// Still registered to the same device, but no readable state this time.
    #[must_use]
    pub fn silent(&self, device: Uuid, channel: Uuid) -> bool {
        self.silent.contains(&(device, channel))
    }

    /// Consume the authenticated socket for this exact, readable switch only.
    #[must_use]
    pub fn into_switch(mut self, device: Uuid, channel: Uuid) -> Option<VerifiedSwitch> {
        let report = self.reports.remove(&channel)?;
        report.switch()?;
        (report.device == device).then(|| VerifiedSwitch {
            socket: self.socket,
            device_id: device.simple().to_string(),
            entity_id: report.entity.id,
        })
    }
}

async fn registry(socket: &mut Socket, id: u32) -> Result<HashMap<String, Entry>, Failure> {
    let entries: Vec<Entry> = command(socket, id, "config/entity_registry/list").await?;
    if entries.len() > MAX_ENTRIES {
        return Err(Error::UnexpectedReply.into());
    }
    let mut ids = HashSet::new();
    let mut registry = HashMap::new();
    for entry in entries {
        if entry.id.is_nil()
            || !ids.insert(entry.id)
            || registry.insert(entry.entity_id.clone(), entry).is_some()
        {
            return Err(Failure::Ambiguous);
        }
    }
    Ok(registry)
}

fn join(
    registry: &mut HashMap<String, Entry>,
    states: Vec<State>,
) -> Result<HashMap<Uuid, Report>, Failure> {
    if states.len() > MAX_ENTRIES {
        return Err(Error::UnexpectedReply.into());
    }
    let mut reports = HashMap::new();
    let mut seen = HashSet::new();
    for state in states {
        if !seen.insert(state.entity_id.clone()) {
            return Err(Failure::Ambiguous);
        }
        // A missing class keeps a known registration silent. An explicit
        // incompatible class (e.g. interval energy) retires the old role.
        if state.missing_class() {
            continue;
        }
        if let Some(entry) = registry.remove(&state.entity_id)
            && let Some(report) = Report::from_state(entry, state)
        {
            reports.insert(report.channel, report);
        }
    }
    Ok(reports)
}
