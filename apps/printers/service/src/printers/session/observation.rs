use std::sync::Arc;

use crate::database::Pool;
use sqlx::types::chrono::{DateTime, Utc};
use tokio::sync::{broadcast, mpsc};
use uuid::Uuid;

use super::{Command, History, Jobs, PrinterStatus, Session, Sessions, handoff, webcams};
use crate::printers::errors;
use crate::printers::finish_photo::Candidate;
use crate::printers::history;
use crate::printers::hours::Evidence;
use crate::printers::protocol::{BambuObservation, RecordBambuMode, StatusError};
use crate::printers::store::{self, Connection};
use crate::printers::usage::OccupancyStamps;

pub(super) struct Poll {
    pub(super) status: PrinterStatus,
    pub(super) at: DateTime<Utc>,
    hours: Evidence,
}

impl Session {
    pub(super) async fn poll(
        &mut self,
        webcams: &mut webcams::Refresh,
        previous_failure: &mut Option<StatusError>,
    ) -> Poll {
        let model = self.printer.model;
        let result = self
            .live
            .status(&self.http, self.printer.target(), model)
            .await;
        let failure = result.as_ref().err().copied();
        self.note_reachability(*previous_failure, failure);
        *previous_failure = failure;
        webcams.check(self, result.is_ok()).await;
        let (mut status, hours) = match result {
            Ok(status) => {
                let hours = self.live.hours(self.printer.target(), &status).await;
                (errors::with_door(status, model.door_sensor), hours)
            }
            Err(_) => (PrinterStatus::unavailable(), Evidence::Unavailable),
        };
        // Filament reads the saved positions, not the catalog-enriched printer card.
        if let Some(positions) = status
            .readings
            .as_mut()
            .and_then(|readings| readings.positions.as_mut())
        {
            for position in positions {
                self.filaments.describe(&mut position.slot);
            }
        }
        let now = Utc::now();
        let at = DateTime::from_timestamp_micros(now.timestamp_micros()).unwrap_or(now);
        Poll { status, at, hours }
    }

    /// Logs when the connection recovers or the reason it cannot be used changes.
    fn note_reachability(&self, was: Option<StatusError>, now: Option<StatusError>) {
        if was == now {
            return;
        }
        let Some(failure) = now else {
            tracing::info!(printer = %self.id, "printer is answering again");
            return;
        };
        let reason = match failure {
            StatusError::BambuCertificate => "Bambu MQTT certificate could not be verified",
            StatusError::Unreachable => "printer stopped answering",
        };
        tracing::warn!(printer = %self.id, address = %self.printer.address, "{reason}");
    }

    /// Removes this session's entry, unless a newer session already replaced it.
    pub(super) fn forget(&self) {
        let mut tasks = self.tasks.lock().expect("printer sessions");
        if Self::is_current(&tasks, self.id) {
            tasks.remove(&self.id);
            self.history.forget(self.id);
            self.plate_images.forget(self.id);
            self.finish_photos.forget(self.id);
            self.alert_photos.forget(self.id);
        }
    }

    /// Use the same observation time as the job journal. A replaced session
    /// must not create a channel or submit a late poll after a binding edit.
    pub(super) async fn keep(
        &mut self,
        queue: Option<&handoff::Queue>,
        update: &PrinterStatus,
        at: DateTime<Utc>,
    ) {
        let sample = {
            let tasks = self.tasks.lock().expect("printer sessions");
            if !Self::is_current(&tasks, self.id) {
                return;
            }
            self.fetched.observe(&self.plate_images, self.id, update);
            self.history.note(self.id, update, at.timestamp())
        };
        if let Some(queue) = queue {
            queue.offer(self.id, history::Poll::new(update, at));
        } else {
            // The installed path has no queue and still persists the
            // eligible minute sample before publishing live status.
            history::keep(&self.pool, &self.printer, sample).await;
        }
    }

    /// Save the evidence from this poll before fetching any image.
    pub(super) async fn saved(
        &mut self,
        jobs: &mut Jobs,
        poll: Poll,
        finished: Option<(String, Candidate)>,
        inbox: &mut mpsc::Receiver<Command>,
    ) -> Option<Command> {
        let update = &poll.status;
        let observed_at = poll.at;
        {
            // Equipment edits share this gate. A saved status does not
            // entitle a retired session to publish later evidence.
            let configuration = self.configuration.clone();
            let _gate = configuration.lock().await;
            if !store::session_is_current(&self.pool, self.id, self.printer.revision)
                .await
                .unwrap_or(false)
            {
                return None;
            }
            if self
                .hours
                .record(&self.pool, &self.printer, poll.hours, observed_at)
                .await
            {
                let _ = self.maintenance_wakes.send(self.id);
            }
            let stamps = self.record_materials(update, observed_at).await;
            let tracked = self.track(jobs, update, &stamps).await;
            if tracked && let Some(job) = jobs.alert_photo_job(update) {
                self.alert_photos.observe(
                    self.id,
                    job,
                    observed_at,
                    finished.as_ref().map(|(_, candidate)| candidate),
                );
            } else {
                self.alert_photos.forget(self.id);
            }
            if tracked {
                self.prepare_plate(jobs);
            }
            if let Some((job, candidate)) = finished
                && store::still_current(&self.pool, self.id, candidate.revision).await
            {
                self.keep_picture(&self.finish_photos, job, candidate.image);
            }
        }
        self.fetch_plate_image(update, inbox).await
    }

    /// Only start the camera task after publishing the current job witness.
    fn prepare_plate(&self, jobs: &mut Jobs) {
        if let Some((job, calibration)) = jobs.take_preparation()
            && let Some(cameras) = &self.cameras
        {
            drop(crate::printers::plate_check::observe(
                &self.pool,
                cameras,
                &self.alert_photos.plate_checks,
                &self.printer,
                job,
                calibration,
            ));
        }
    }

    async fn track(
        &self,
        jobs: &mut Jobs,
        update: &PrinterStatus,
        stamps: &OccupancyStamps,
    ) -> bool {
        let accepted = match jobs
            .observe_with_occupancy(&self.pool, update, stamps)
            .await
        {
            Ok(active) => active,
            Err(error) => {
                tracing::warn!(printer = %self.id, %error, "printer job was not recorded");
                return false;
            }
        };
        if let Some(job) = accepted
            && let Some(cameras) = &self.cameras
        {
            let layer = update.readings.as_ref().and_then(|r| r.details.layer);
            jobs.recorder
                .observe(&self.pool, cameras, &self.printer, job, layer);
        }
        true
    }
}

impl Sessions {
    pub(in crate::printers) fn maintenance_wakes(&self) -> broadcast::Receiver<Uuid> {
        self.maintenance_wakes.subscribe()
    }

    pub(in crate::printers) fn alert_photos(&self) -> crate::printers::job_alerts::photo::Photos {
        self.alert_photos.clone()
    }

    /// Select Observations instead of the installed Machines sample store.
    /// The release must bind the pair before initializing this registry.
    #[must_use]
    pub fn with_history(
        mut self,
        issuer: prism3d_contracts::observations::measurements_v1::HistoryIssuer,
        port: Arc<dyn prism3d_contracts::observations::printer_v1::PrinterGraphs>,
    ) -> Self {
        self.history = History::bound(issuer, port);
        self
    }

    /// Mount the read-only archive port on the selected Observations history.
    /// Bind after `with_history`, before starting the registry.
    #[must_use]
    pub fn with_print_archives(mut self, reopen: Arc<crate::print_archives::Reopen>) -> Self {
        self.history.archives = Some(reopen);
        self
    }

    pub(in crate::printers) fn files_port(&self) -> Option<u16> {
        self.bambu_files
    }

    pub(super) fn mode_recorder(&self, pool: &Pool, printer: &Connection) -> RecordBambuMode {
        let (pool, printer, configuration) = (
            pool.clone(),
            Arc::new(printer.clone()),
            self.configuration.clone(),
        );
        Arc::new(move |observed| {
            let (pool, printer, configuration) =
                (pool.clone(), printer.clone(), configuration.clone());
            Box::pin(async move {
                // A binding edit can retire a reader, but cannot replace it between accepting
                // evidence and revoking its consent. Neither waits here for an MQTT report.
                let _gate = configuration.lock().await;
                accept_mode(&pool, &printer, observed).await
            })
        })
    }
}

async fn accept_mode(pool: &Pool, printer: &Connection, observed: BambuObservation) -> bool {
    store::record_mode(pool, printer, observed)
        .await
        .unwrap_or_else(|error| {
            tracing::warn!(printer = %printer.id, %error, "Bambu mode was not saved");
            false
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::printers::models;
    use crate::printers::protocol::{BambuControls, DeveloperMode, Protocol, Target};
    use crate::printers::store::Changes;
    use std::task::{Context, Poll, Waker};
    #[tokio::test]
    async fn a_model_edit_winning_the_lock_cannot_pass_manual_consent_to_its_successor()
    -> Result<(), sqlx::Error> {
        let db = crate::test_database::Database::new().await;
        let pool = &db.pool;
        let target = Target {
            address: "printer.test",
            username: None,
            serial: Some("serial"),
            secret: Some("code"),
        };
        let outgoing = store::NewPrinter {
            name: "X1C",
            location: None,
            camera_rotation: None,
            target,
            model: models::find("bambu-x1c").unwrap(),
        }
        .insert(
            pool.into(),
            Some((DeveloperMode::Unverified, BambuControls::Manual)),
            None,
        )
        .await?;
        let (id, revision) = (outgoing.id, outgoing.revision);
        assert_eq!(store::manual_for(pool.into(), &outgoing).await?, Some(true));

        let sessions = Sessions::default();
        let edit_gate = sessions.configuration().lock().await;
        let record = sessions.mode_recorder(pool, &outgoing);
        let mut off = record(BambuObservation {
            mode: DeveloperMode::Off,
            conclusive_seen: true,
        });
        // The reader classified Off, but the edit already holds the configuration lock.
        assert_eq!(
            off.as_mut().poll(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        );
        let successor_revision = Uuid::new_v4();
        let changes = Changes {
            name: "P1S",
            location: None,
            model: models::find("bambu-p1s").unwrap(),
            target,
            reconnect: false,
            camera: None,
            camera_rotation: None,
            revision,
            restart_as: Some(successor_revision),
            observed_bambu_version: None,
            developer_mode: None,
            bambu_manual: None,
        };
        assert!(store::update(pool.into(), id, changes).await?);
        let successor = store::connection(pool, id).await?.unwrap();
        assert_eq!(successor.revision, successor_revision);
        assert_eq!(
            store::manual_for(pool.into(), &successor).await?,
            Some(false)
        );
        drop(edit_gate);
        assert!(
            !off.await,
            "retired evidence cannot write to the new revision"
        );

        let record = sessions.mode_recorder(pool, &successor);
        assert!(record(BambuObservation::default()).await);
        assert_eq!(
            store::manual_for(pool.into(), &successor).await?,
            Some(false)
        );
        Ok(())
    }

    #[tokio::test]
    async fn a_closed_store_cannot_accept_a_live_observation() -> Result<(), sqlx::Error> {
        let database = crate::test_database::Database::new().await;
        let pool = database.pool.clone();
        pool.close().await;
        let printer = Connection {
            id: Uuid::new_v4(),
            revision: Uuid::new_v4(),
            bambu_observation_version: 0,
            protocol: Protocol::Bambu,
            address: "printer.test".into(),
            username: None,
            token: None,
            serial: None,
            model: crate::printers::models::find("bambu-x1c").unwrap(),
        };
        let observed = BambuObservation {
            mode: DeveloperMode::Off,
            conclusive_seen: true,
        };
        assert!(!accept_mode(&pool, &printer, observed).await);
        Ok(())
    }
}
