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
        while !matches!(
            source.recv().await,
            Err(broadcast::error::RecvError::Closed)
        ) {
            wake.send_replace(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use prism3d_contracts::observations::measurements_v1::Capability;
    use uuid::Uuid;

    #[tokio::test]
    async fn coalesces_lag_and_keeps_the_other_subscriptions_after_a_disconnect() {
        let (jobs, j) = watch::channel(());
        let (drying, d) = watch::channel(());
        let (readings, r) = broadcast::channel(1);
        let mut hints = Hints {
            jobs: Some(j),
            drying: Some(d),
            readings: Some(r),
        };
        let series = Series {
            source: Uuid::from_u128(1).into(),
            generation: Uuid::from_u128(2).into(),
            device: Uuid::from_u128(3).into(),
            channel: Uuid::from_u128(4).into(),
            capability: Capability::Power,
        };
        let (wake, mut receiver) = watch::channel(());
        let mut relay = Box::pin(hints.forward(wake));
        jobs.send_replace(());
        jobs.send_replace(());
        assert!(futures::poll!(&mut relay).is_pending());
        assert!(receiver.has_changed().unwrap());
        receiver.borrow_and_update();
        drop(jobs);
        assert!(futures::poll!(&mut relay).is_pending());
        assert!(!receiver.has_changed().unwrap());
        readings.send(series).unwrap();
        readings.send(series).unwrap();
        assert!(futures::poll!(&mut relay).is_pending());
        assert!(receiver.has_changed().unwrap());
        receiver.borrow_and_update();
        drop(readings);
        drying.send_replace(());
        assert!(futures::poll!(&mut relay).is_pending());
        assert!(receiver.has_changed().unwrap());
        receiver.borrow_and_update();
        drop(drying);
        assert!(futures::poll!(&mut relay).is_pending());
        assert!(receiver.changed().await.is_err());
    }
}
