use std::{future::Future, pin::Pin, sync::Mutex};

use prism3d_contracts::{
    host::devices_v1::{
        Capability, Current, DeviceError, Evidence, Freshness, Sample, SwitchState, publish,
    },
    observations::measurements_v1::{
        Capability as Kind, Finite, MeasurementWriter, Observation, ProducerAccess, ProducerGrant,
        Quality, Reading, Series, Unit, WriteError, WriteOutcome, bind_producer,
    },
};
use uuid::Uuid;

use super::{
    adapter::Adapter,
    conformance::{Event, Fixture, Workshop, assignment, at, target, watts},
    meter, outlet,
    support::resolve,
};

// One receipt to inspect at the existing submission boundary. No history service.
struct Sink {
    access: ProducerAccess,
    receipt: Mutex<Option<Observation>>,
}

impl MeasurementWriter for Sink {
    fn submit<'a>(
        &'a self,
        grant: &'a ProducerGrant,
        observation: Observation,
    ) -> Pin<Box<dyn Future<Output = Result<WriteOutcome, WriteError>> + Send + 'a>> {
        Box::pin(async move {
            self.access.authorize(grant, observation.series)?;
            let mut receipt = self.receipt.lock().unwrap();
            if let Some(existing) = *receipt {
                return observation.check_retry(existing);
            }
            *receipt = Some(observation);
            Ok(WriteOutcome::Committed)
        })
    }
}

fn series(capability: Kind) -> Series {
    Series {
        source: Uuid::from_u128(1).into(),
        generation: Uuid::from_u128(3).into(),
        device: Uuid::from_u128(4).into(),
        capability,
        channel: Uuid::from_u128(5).into(),
    }
}

fn writer(kind: Kind) -> (ProducerGrant, Sink) {
    let (grant, access) = bind_producer(series(kind));
    (
        grant,
        Sink {
            access,
            receipt: Mutex::new(None),
        },
    )
}

fn reading(value: f64, target: f64) -> Reading {
    Reading::Available {
        value: Finite::new(value).unwrap(),
        target: Some(Finite::new(target).unwrap()),
        quality: Quality::Estimated,
    }
}

#[test]
fn all_measurement_channels_submit_the_original_evidence_and_keep_retry_identity() {
    for (capability, kind, unit) in [
        (Capability::Temperature, Kind::Temperature, Unit::Celsius),
        (
            Capability::RelativeHumidity,
            Kind::RelativeHumidity,
            Unit::Percent,
        ),
        (Capability::Power, Kind::Power, Unit::Watts),
        (Capability::Energy, Kind::Energy, Unit::KilowattHours),
    ] {
        let (grant, sink) = writer(kind);
        let input = Evidence::Measurement {
            unit,
            reading: reading(12.75, 15.0),
        };
        let adapter = Adapter::with_reading(capability, input);
        let sample = adapter.0.lock().unwrap().slot.latest().unwrap();
        assert_eq!(
            resolve(publish(&adapter, sample, &sink, &grant)),
            Ok(WriteOutcome::Committed)
        );
        assert_eq!(
            *sink.receipt.lock().unwrap(),
            Some(Observation {
                series: series(kind),
                id: Uuid::from_u128(20).into(),
                observed_at: at(20),
                reading: reading(12.75, 15.0),
            })
        );
        assert_eq!(
            resolve(publish(&adapter, sample, &sink, &grant)),
            Ok(WriteOutcome::Duplicate)
        );
        let (foreign, _) = writer(kind);
        assert_eq!(
            resolve(publish(&adapter, sample, &sink, &foreign)),
            Err(DeviceError::Submission(WriteError::Forbidden))
        );
    }
}

#[test]
fn a_switch_cannot_be_published_as_power_and_wrong_units_never_enter_history() {
    let (grant, sink) = writer(Kind::Power);
    let switch = outlet();
    let sample = switch.0.lock().unwrap().slot.latest().unwrap();
    assert_eq!(
        resolve(publish(&switch, sample, &sink, &grant)),
        Err(DeviceError::Unsupported)
    );
    assert_eq!(*sink.receipt.lock().unwrap(), None);
    assert_eq!(assignment(Capability::Switch).scope(), None);
    for (capability, evidence) in [
        (Capability::Power, Evidence::Switch(Some(SwitchState::On))),
        (Capability::Energy, watts(1.0)),
        (Capability::Switch, watts(0.0)),
        (
            Capability::RelativeHumidity,
            Evidence::Measurement {
                unit: Unit::Percent,
                reading: reading(-1.0, 100.0),
            },
        ),
        (
            Capability::RelativeHumidity,
            Evidence::Measurement {
                unit: Unit::Percent,
                reading: reading(0.0, 101.0),
            },
        ),
    ] {
        assert_eq!(
            Sample::new(
                target(capability),
                Uuid::nil().into(),
                at(1),
                at(2),
                evidence
            ),
            Err(DeviceError::InvalidReading)
        );
    }
}

#[test]
fn stale_generations_and_credential_revisions_cannot_submit_even_with_a_series_grant() {
    let (grant, sink) = writer(Kind::Power);
    for change in [Event::RotateCredentials, Event::ReplaceGeneration] {
        let adapter = meter();
        let before = adapter.0.lock().unwrap().slot.latest().unwrap();
        resolve(adapter.event(change));
        assert_eq!(
            resolve(publish(&adapter, before, &sink, &grant)),
            Err(DeviceError::SourceChanged)
        );
        assert_eq!(*sink.receipt.lock().unwrap(), None);
    }
}

#[test]
fn unavailability_survives_normalization_and_beats_a_same_time_live_report() {
    let w = Workshop::new(meter(), assignment(Capability::Power));
    resolve(w.fixture.event(Event::Disconnect));
    let outage = resolve(w.read()).unwrap().unwrap().sample;
    let (grant, sink) = writer(Kind::Power);
    assert_eq!(
        resolve(publish(&*w.fixture, outage, &sink, &grant)),
        Ok(WriteOutcome::Committed)
    );
    assert_eq!(
        sink.receipt.lock().unwrap().unwrap().reading,
        Reading::Unavailable
    );
    let mut live = Current::new(target(Capability::Power));
    let report = Sample::new(
        target(Capability::Power),
        Uuid::nil().into(),
        at(30),
        at(50),
        watts(3.0),
    )
    .unwrap();
    live.update(report).unwrap();
    live.update(outage).unwrap();
    assert_eq!(live.update(report), Err(DeviceError::NotFresh));
    assert_eq!(
        live.latest().unwrap().freshness(at(31)),
        Freshness::Unavailable
    );
}
