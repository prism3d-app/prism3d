//! The controller owns the Matter subscription. Timestamp-free WebSocket
//! events are hints only; they never become observations themselves.

use std::{collections::HashMap, sync::Arc, time::Duration};

use chrono::{DateTime, TimeDelta, Utc};
use serde_json::{Value, json};
use tokio::{sync::Mutex, time::timeout};
use uuid::Uuid;

use super::{
    Capability, Clock, Controller, DEADLINE, DeviceError, Enrollment, Registration, Sample,
    Session, enrollment::Node,
};

// Poll quiet devices too, including a plug whose relay never changes.
const REFRESH: Duration = Duration::from_secs(20);
const EXPIRES: TimeDelta = TimeDelta::seconds(45);
// Coalesce bursts of change events; bound retry load on a broken controller.
const DEBOUNCE: Duration = Duration::from_millis(100);
const RETRY: Duration = Duration::from_secs(2);

#[derive(Default)]
pub(super) struct Live {
    pub(super) samples: HashMap<Capability, Sample>,
    pub(super) blocked: Option<DeviceError>,
    pub(super) online: bool,
    pub(super) epoch: Uuid,
    last: Option<DateTime<Utc>>,
    #[cfg(test)]
    pub(super) sequence: usize,
    #[cfg(test)]
    pub(super) changed: Arc<tokio::sync::Notify>,
}

impl Live {
    pub(super) fn new(cutoff: Option<DateTime<Utc>>) -> Self {
        Self {
            last: cutoff,
            ..Self::default()
        }
    }

    pub(super) fn quarantine(&mut self, error: DeviceError) {
        if matches!(
            error,
            DeviceError::Ambiguous | DeviceError::SourceChanged | DeviceError::Unsupported
        ) {
            self.blocked = Some(error);
            #[cfg(test)]
            self.changed.notify_one();
        }
    }

    fn record(
        &mut self,
        worker: &Worker,
        attributes: Option<&Value>,
        at: DateTime<Utc>,
    ) -> Result<(), DeviceError> {
        if self
            .last
            .is_some_and(|last| at < last || (at == last && attributes.is_some()))
        {
            return Ok(());
        }
        let until = at
            .checked_add_signed(EXPIRES)
            .ok_or(DeviceError::InvalidReading)?;
        let record = &worker.enrollment;
        self.online = attributes.is_some();
        self.last = Some(at);
        for role in record.roles() {
            let evidence = record.evidence(role, attributes.unwrap_or(&Value::Null));
            let sample = Sample::new(
                worker.ids.target(role),
                Uuid::new_v4().into(),
                at,
                until,
                evidence,
            )?;
            self.samples.insert(role, sample);
        }
        Ok(())
    }
}

pub(super) struct Worker {
    pub(super) controller: Arc<Controller>,
    pub(super) enrollment: Arc<Enrollment>,
    pub(super) ids: Registration,
    pub(super) live: Arc<Mutex<Live>>,
    pub(super) clock: Arc<Clock>,
}

impl Worker {
    pub(super) async fn run(self) {
        while let Err(error) = self.listen().await {
            let mut live = self.live.lock().await;
            live.quarantine(error);
            if live.blocked.is_some() {
                return;
            }
            if (live.online || live.samples.is_empty())
                && live.record(&self, None, self.clock.now()).is_err()
            {
                return;
            }
            #[cfg(test)]
            live.changed.notify_one();
            drop(live);
            tokio::time::sleep(RETRY).await;
        }
    }

    async fn listen(&self) -> Result<(), DeviceError> {
        let mut events = self.controller.open().await?;
        let result = events
            .request("start_listening", json!({}), DEADLINE)
            .await?;
        let nodes = result.as_array().ok_or(DeviceError::InvalidReading)?;
        let mut selected = nodes
            .iter()
            .filter(|node| node["node_id"] == self.enrollment.pairing.node_id);
        let node = selected.next().ok_or(DeviceError::SourceChanged)?;
        if selected.next().is_some() {
            return Err(DeviceError::Ambiguous);
        }
        Node::parse(node.clone())?.verify(&self.enrollment.pairing)?;
        loop {
            // Keep listening during the direct read. Losing the subscription
            // cancels that read; bursts of hints require just one follow-up.
            let mut pending = false;
            let refresh = self.refresh();
            tokio::pin!(refresh);
            loop {
                tokio::select! {
                    event = self.changed(&mut events) => {
                        event?;
                        pending = true;
                    }
                    result = &mut refresh => {
                        result?;
                        break;
                    }
                }
            }
            if !pending && let Ok(event) = timeout(REFRESH, self.changed(&mut events)).await {
                event?;
            }
            tokio::time::sleep(DEBOUNCE).await;
        }
    }

    async fn refresh(&self) -> Result<(), DeviceError> {
        let epoch = self.live.lock().await.epoch;
        let (at, high) = self.clock.read();
        let mut session = self.controller.open().await?;
        let attributes = session.read(&self.enrollment.pairing).await?;
        self.enrollment.verify(&attributes)?;
        let mut live = self.live.lock().await;
        if let Some(error) = live.blocked {
            return Err(error);
        }
        if live.epoch == epoch && at >= high {
            live.record(self, Some(&attributes), at)?;
        }
        #[cfg(test)]
        {
            live.sequence += 1;
            live.changed.notify_one();
        }
        Ok(())
    }

    async fn changed(&self, events: &mut Session) -> Result<(), DeviceError> {
        let pairing = &self.enrollment.pairing;
        loop {
            let event = events.next().await?;
            let data = &event["data"];
            match event["event"].as_str() {
                Some("node_removed") if data == pairing.node_id => {
                    return Err(DeviceError::SourceChanged);
                }
                Some("node_added") if data["node_id"] == pairing.node_id => {
                    return Err(DeviceError::Ambiguous);
                }
                Some("node_updated") if data["node_id"] == pairing.node_id => {
                    return Node::parse(data.clone())?.verify(pairing);
                }
                Some("attribute_updated") if data[0] == pairing.node_id => return Ok(()),
                Some("server_shutdown" | "server_info_updated") | None => {
                    return Err(DeviceError::Unavailable);
                }
                _ => {}
            }
        }
    }
}
