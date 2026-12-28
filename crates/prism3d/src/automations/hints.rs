//! A hint carries no authority. Lag means "catch up", and closure
//! retires just that wait. The owner's periodic sweep remains active.

use std::convert::Infallible;

use prism3d_contracts::observations::measurements_v1::Series;
use tokio::sync::{broadcast, watch};

#[derive(Default)]
pub(super) struct Hints {
    pub jobs: Option<watch::Receiver<()>>,
    pub drying: Option<watch::Receiver<()>>,
    pub readings: Option<broadcast::Receiver<Series>>,
}

impl Hints {
    pub async fn forward(&mut self, wake: watch::Sender<()>) -> Infallible {
        tokio::join!(
            relay(self.jobs.as_mut(), &wake),
            relay(self.drying.as_mut(), &wake),
            observations(self.readings.as_mut(), &wake),
        );
        drop(wake);
        std::future::pending().await
    }
}

async fn relay(source: Option<&mut watch::Receiver<()>>, wake: &watch::Sender<()>) {
    if let Some(source) = source {
        while source.changed().await.is_ok() {
            wake.send_replace(());
        }
    }
}

async fn observations(source: Option<&mut broadcast::Receiver<Series>>, wake: &watch::Sender<()>) {
    if let Some(source) = source {
        while !matches!(source.recv().await, Err(broadcast::error::RecvError::Closed)) {
            wake.send_replace(());
        }
    }
}
