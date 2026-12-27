# Archive maintenance under installation custody

The [release runner](../../crates/prism3d/src/custody/archives.rs) schedules
[logical release](observations-archive-chunks.md#scheduled-expiry). It does
not choose retention, recover incomplete publications, remove physical bytes,
credit quota or release snapshot pins.

## Composition

Only a trusted release with [independent custody](snapshots-v1.md#release-custody-and-deferred-cleanup)
can start this worker. Do not start it during restore or use a catalog's
bootstrap method to establish authority.

1. Under deployment exclusion, verify every mounted generation against
   evidence outside the stores. Supply the enrolled history, Storage lineage,
   independent `Witness` and **one** existing registry to `Installation::new`.
   Open `ArchiveOwner::sqlite` or `ArchiveOwner::postgres` with that history.
   Use `owner.observations().printer_history(...)` for Machines. The shared
   `Arc<Observations>` keeps commit notifications on the same channels;
   opening a second handle on the same database would not. Opening can
   [migrate the owner](observations-archive-chunks.md#forward-recovery-and-rollback).
2. Call `Installation::bind_archives` on the shared installation with the
   Host pool, backup audience, release and other owners, that `ArchiveOwner`
   and its `HostImage`. Do **not** also provide an Observations peer.
   This registers the real snapshot participant, checks the roster, history
   and namespace, and returns the Host port and a single-use runner. Use the
   same enrolled namespace for publication. No grant survives restart.
3. Keep `snapshots` alive. Once replay is safe, call `maintenance.start`
   with a trusted UTC clock (for example `Utc::now` on a verified host) and
   a nonblocking observer of `Turn`. Neither input comes from a request,
   an observation or the backup. Supervise the returned `Worker`.

## Turns and shutdown

Startup gets one turn immediately. The worker waits one minute **after**
each completed turn; missed time never triggers a burst. Each turn reserves
one `retry_release()` followed by one `expire_due(now)`. Each can process
at most one archive (up to 4,096 references). This is a work bound, not a
timeout on a dispatched commit. A retry needs no deadline, even after a
backward clock correction.

Inspect `retry` and `deadline` independently. `Idle` means only that queue
was empty. `Settled` identifies the completed archive. `Failed` leaves
recovery in the owner journal and causes one `Backoff` turn on **that queue
only**. For example, a refused retry cannot prevent the same turn's new
deadline. A committed tombstone blocks new reads even if Storage still
owes a release receipt.

Every step needs fresh `Installation::writer` admission and the original
Host registration, even across a rebind to identical history. A cut can
run between steps. Admission can be cancelled while it waits behind a cut;
once started, the step retains its writer and witness lease through Storage
and the final owner acknowledgement. A concurrent cut then fails interrupted.
Lost custody stops both queues. An owner-reported history mismatch also
quarantines this installation across rebinds. Keep the deployment fenced,
preserve evidence and follow the [rotation and reconciliation procedure](snapshots-v1.md#release-custody-and-deferred-cleanup).

Await `worker.run_until(shutdown_signal)` to observe terminal errors or stop
and drain on shutdown. `worker.shutdown().await` requests an immediate drain.
Dropping the handle or cancelling the wait signals stop, **not** successful
drain. Keep the runtime, stores and deployment exclusion alive until admitted
work ends. Never abort an owner commit or restart on an uncertain outcome.

## Verification, not activation

The [maintenance tests](../../crates/prism3d/tests/archive_maintenance.rs)
compose real Host, Filament, Storage and Observations adapters with a fixture
witness, local objects and controlled clocks. They block and refuse Storage
updates, reopen the owner, exercise both queue budgets and verify snapshot
exclusion and pinned bytes.

```sh
MACHINES_TEST_ENGINE=sqlite cargo test --locked -p prism3d --test archive_maintenance
MACHINES_TEST_ENGINE=postgres python3 -B -m tools.ci.rust_postgres cargo test --locked -p prism3d --test archive_maintenance
```

Here the selector chooses both Observations and Storage; Host and Filament
use independent SQLite stores. No package starts the worker. Installed
activation under [#478](https://github.com/prism3d-app/prism3d/issues/478)
still requires independent durable evidence, a complete deployment writer
fence and recovery verification with all installed owners. Linking the
library does not provide those guarantees.
