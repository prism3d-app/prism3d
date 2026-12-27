# Filament drying archives

[`DryingCapture`](../../apps/filament/service/src/place_climate/archives.rs)
connects Filament's committed detector results to the
[Observations archive worker](observations-archive-chunks.md). It does not
start a publisher, enable capture or add a user route.

## Selecting evidence

1. Register the exact place channels from the [ordered publisher](observations-dryer-inputs-v1.md)
   with the recorder. Submit normalized observations for configured capture
   purposes and the paired inputs for the detector independently. A graph
   average, a spool entry and a detector checkpoint are not archive inputs.
2. Once the worker commits a terminal session, call
   `DryingCapture::resolve(&inventory, session_id)` in trusted composition.
   `None` means there is no verified selection. Do not substitute the current
   bindings or a different session. A database error is not an empty result.
3. Use `session()` and `place()` for both `Attempt::Drying` and `Session::drying`.
   Check `Archives::selection` for that session first. Resume its existing
   archive ID and immutable plan on retry; do not allocate another ID.
   For a new selection, use the recorded `meters()` and `range().start()`
   with `Recorder::provision`, then `range().end()` and the corresponding
   `Succeeded` or `Interrupted` outcome with `Recorder::seal`. Use the
   original approved policy, with no pre-event extension. Keep the sealed
   bytes through prepare, stage and finalize. No selected readings or an
   excluded outcome means no archive.

The [Filament snapshot](../../apps/filament/service/src/place_climate/archives/store.rs)
requires a dryer and one unambiguous power assignment with the recorded
revision. Optional cumulative energy has its own revision and may come from
another device in the same source generation. Both assignments must cover
the detector evidence through the last confirmation, even when the first
standby edge came earlier. A partial overlap, missing assignment for an
energy result or legacy entity name cannot prove the association.

Only the measured part of a run is eligible. A confirmed finish selects
`[detected_start, detected_end)`. An interruption has **no finish**:
select through the committed `last_reading` inclusive (the exclusive bound
is its successor at Observations' nanosecond precision). Do not include a
later disconnect, timer target or reconnect by inference. Keep the
interrupted outcome distinct from a gap in archive collection. Active,
manually timed without confirmed edges, discarded or corrected results
cannot authorize a selection. Unassigned spool credit does not change a
confirmed dryer interval.

Filament [schema 4](../../apps/filament/service/migrations/README.md)
stores the exact start, optional finish and last reading with the session.
The ordinary inventory columns have only microsecond precision. They must
agree with the exact edges at that precision but cannot replace them.
Pre-upgrade records remain visible as history, not as archive authority.
Reopening a verified session does not require retained detector inputs.

## Reading a slice

Resolve the session again and obtain the archive ID from its owner journal,
not from a caller-selected association. Bind `capture.access(&inventory,
identity, archive_id)` to `Archives::reader` for `ResourceOwner::Filament`
and the same Host audience. Give the consumer only that reader. Each
decision requires current inventory admission, unchanged session and
assignment evidence, the registered archive ID, one exact series and a
range inside the measured interval. Observations checks `ViewWorkshop` and
matches the session, place and binding against its publication before
opening Storage. Neither port grants power control.

A later rebind invalidates a verifier that saw an open assignment. Resolve
again: a closed historical assignment can still prove the old run, but its
successor cannot read those bytes. A rebind during the evidence interval
invalidates the association itself. Do not reuse the previous decision when
an owner or Host is unavailable.

## Disposable integration

Run the [integration suite](../../crates/prism3d/tests/drying_archives.rs)
with both owner engine selections. Host admission uses a separate disposable
PostgreSQL database in either case.

```sh
MACHINES_TEST_ENGINE=sqlite python3 -B -m tools.ci.rust_postgres cargo test --locked -p prism3d --test drying_archives
MACHINES_TEST_ENGINE=postgres python3 -B -m tools.ci.rust_postgres cargo test --locked -p prism3d --test drying_archives
```

The fixture supplies the bindings, detector settings and readings. The
mounted Filament worker commits the sessions. The test composes the real
recorder, managed Storage registry and authorized reader across restart
and graph pruning. It also expires a finalized archive before sealing the
next run on the same meters. The old archive is unreadable, the original
Filament evidence is unchanged and the pending readings still produce
the next archive. It reopens a separate SQLite image or restores the
relevant rows from the PostgreSQL owner export and checks the original
nanosecond bounds. This is not provider rollout or installed verification.
