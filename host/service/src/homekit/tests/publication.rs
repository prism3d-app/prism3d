use std::pin::Pin;

use prism3d_contracts::observations::measurements_v1::{
    MeasurementWriter, Observation, ProducerAccess, ProducerGrant, WriteError, WriteOutcome,
    bind_producer,
};

use super::*;

struct Journal {
    access: ProducerAccess,
    recorded: Mutex<Option<Observation>>,
}

impl MeasurementWriter for Journal {
    fn submit<'a>(
        &'a self,
        grant: &'a ProducerGrant,
        input: Observation,
    ) -> Pin<Box<dyn Future<Output = Result<WriteOutcome, WriteError>> + Send + 'a>> {
        Box::pin(async move {
            self.access.authorize(grant, input.series)?;
            let mut recorded = self.recorded.lock().await;
            if let Some(previous) = *recorded {
                return input.check_retry(previous);
            }
            *recorded = Some(input);
            Ok(WriteOutcome::Committed)
        })
    }
}

#[tokio::test]
async fn quarantine_survives_restore_and_permits_only_the_original_outage_to_reach_history() {
    let d = Device::new(vec![temperature()]).await;
    let reading = d.poll(20).await.samples[0];
    d.accessory.state.lock().await.replacement = true;
    let gap = d.poll(30).await.samples[0];
    let series = target(Temperature).endpoint.series().unwrap();
    let (grant, access) = bind_producer(series);
    let writer = Journal {
        access,
        recorded: Mutex::new(None),
    };
    assert_eq!(
        d.adapter.publish(reading, &writer, &grant).await,
        Err(DeviceError::SourceChanged)
    );
    assert_eq!(
        d.adapter.publish(gap, &writer, &grant).await,
        Ok(WriteOutcome::Committed)
    );
    assert_eq!(
        *writer.recorded.lock().await,
        Some(Observation {
            series,
            id: gap.id(),
            observed_at: at(30),
            reading: Reading::Unavailable,
        })
    );
    let sealed = d.snapshot().await;
    d.accessory.state.lock().await.replacement = false;
    let restored = d.restore(&sealed);
    assert_eq!(restored.discover().await, Err(DeviceError::SourceChanged));
    assert_eq!(
        restored.hold(target(Temperature).endpoint).await.err(),
        Some(DeviceError::SourceChanged)
    );
    let retry = restored.poll().await.unwrap();
    assert_eq!(retry.samples, [gap]);
    assert_eq!(
        restored.publish(gap, &writer, &grant).await,
        Ok(WriteOutcome::Duplicate)
    );
    admin()
        .removal(&restored, source(), no_owners())
        .await
        .unwrap()
        .revoke();
    assert_eq!(
        restored.publish(gap, &writer, &grant).await,
        Err(DeviceError::SourceChanged)
    );
}

#[tokio::test]
async fn ambiguous_identity_blocks_discovery_even_if_the_next_database_would_be_unique() {
    let d = Device::new(vec![humidity(), humidity()]).await;
    assert_eq!(d.discover().await, Err(DeviceError::Ambiguous));
    let restored = d.restore(&d.snapshot().await);
    d.accessory.state.lock().await.database = database(vec![humidity()]);
    assert_eq!(restored.discover().await, Err(DeviceError::Ambiguous));
}
