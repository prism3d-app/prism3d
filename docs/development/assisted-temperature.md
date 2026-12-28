# Assisted temperature for place channels

This is a release integration point, not an HTTP or interactive app API.
Packaged deployments still use the [local inbox](observations-dryer-inputs-v1.md#packaged-local-inbox).
Do not install both paths. Follow the [handoff](observations-dryer-inputs-v1.md#filament-owner-integration)
before changing modes. A timer created under `Sources::ordered` can use a
temperature channel even with no configured power detector.

## Trusted projection publisher

1. Use the source's registered `PublisherBindings` and `SensorBindingGrant`.
   Read `current` **before** provider I/O. Never reconstruct the before
   snapshot at delivery time. A change of source generation requires a
   new registration. Stop and drain the retiring publisher.
2. For a normalized [devices v1](devices-v1.md) temperature `Sample`, take
   `Provider::hold(sample.target().endpoint)` after I/O. Keep Host authority,
   source verification and capture policy in the trusted release. Call
   [`record_assisted_temperature`](../../apps/filament/service/src/place_climate/publication/temperature.rs)
   with the grant, before snapshot, sample and owned source hold. Never
   hand raw provider access, holds or a publisher registration to an app
   client. The publisher, not a browser, attests the sample and its stable ID.
3. Finish this operation **before** submitting power from that projection.
   It takes its own inventory writer. Do not call it under `hold_unchanged`
   or another inventory transaction. Power with optional energy still uses
   the [paired publication protocol](observations-dryer-inputs-v1.md#reverse-binding-read-and-pair-submission).
   There is no third meter, cross-store transaction, graph read or appliance
   command. Missing temperature requires no call and is never zero.
4. A foreign grant or wrong source or role is forbidden. A changed generation,
   configuration revision or missing target is stale. Discard the stale
   projection and refresh under current authority. Unavailable storage or
   a lost reply may require retry. If the inventory clock has not advanced
   past the observation, publication also returns `Unavailable`: retirement
   at the same tick would exclude the sample. Recheck authority and retry the
   same sample and original snapshot, not a newly assigned ID or scope.
   `Ok(())` includes legitimate no-ops. A dispatched write owns the opaque
   `into_publication` guard until commit or rollback even if its caller
   stops waiting. There is one write slot per registration and no queue:
   serialize samples or retry `Unavailable` when busy.
5. Stop the producer before replacing the source or shutting down. Keep
   its `PublisherBindings` alive and await `retire_assisted_temperature()`
   before releasing the registration or stopping the runtime. This closes
   temperature admission (`StaleSource`) and joins any dispatched write.
   A cancelled drain can be resumed, not undone. An error reports an
   unsettled result, not permission to replay under a new assignment.
   Drain paired publication separately and retain the source replacement
   fence. Dropping either reply is not a drain.

## Interval and history

Only measured Celsius counts, never a target, estimate, unavailable reading
or future observation. The write rechecks the exact open assignment (place,
revision, source generation, device, role, channel and start) and active
ordered timer together under the inventory lock. Reselecting the same
channel cannot lend an earlier sample to a new interval. A prior valid
measurement survives retirement. An observation arriving after completion
cannot amend history.

Pending candidate peaks keep their observation ID, assignment revision and exact
UTC seconds and nanoseconds, independent of inventory timestamp precision.
Late inputs while active can still win. The [completion transaction](../../apps/filament/service/src/automatic/assisted/completion.rs)
keeps only the maximum witnessed in `[start, end)`, where start is the
person's start or an already detected start they claimed. End is the
confirmed manual finish or the first sustained standby edge, not its later
confirmation or the planned duration. Corrections replace participation,
not this measurement or the plan. The ordinary spool read returns the
session peak separately from the entered temperature and actual visit.

Run `cargo test --locked -p filament-service --test locations automatic::ordered::temperature`
with `FILAMENT_TEST_ENGINE=sqlite` and `FILAMENT_TEST_ENGINE=postgres`.
The tests use synthetic samples and disposable inventory, not installed
source or policy wiring.
