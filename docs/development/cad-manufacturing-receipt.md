# CAD manufacturing receipt

The [target handoff](https://github.com/prism3d-app/prism3d-architecture/blob/main/docs/diagrams/cad-handoff.md)
saves the editable design, drawing preview and checked manufacturing outputs in
one Library revision. They have different purposes. In the app today,
[`result.json`](cad-design-v1.md) is a preview and `.cad` v1 has no manufacturing
receipt. This task does not change the native package reader or Slicer.

## Receipt v1

The receipt contains these fields:

- `version: 1`, a receipt version independent of the design and evaluator.
- `design`, `plan` and `validator`: the SHA-256 digests of the exact `design.json`
  bytes, the independently accepted plan, and the manufacturing validator build.
  The plan includes the expected final IDs, tolerance and placement.
- `mode`: `joined` (one result) or `detachable` (two distinct results).
- `surfaceToleranceMm`: the independently accepted surface tolerance.
- `parts`: the final result IDs with their exact recipe digest, invocation ID,
  SHA-256 and byte count of the placed `mesh.xyz32.tri32.v1` output, design-mm
  pose landmarks, surface and volume evidence, and opening evidence where
  applicable. A named part is not identified by its array index or nearby shape.

Keep the SDK's exact output bytes, not a re-tessellation, regenerated export, or
preview mesh. The plan's recipe digests point to the original source attachments.
The pose describes the already placed mesh. Reading a receipt never reapplies
that placement. Only final results are allowed; cutters and temporary bodies
are not part of the receipt.

An engine-free reader compares the receipt with an independently supplied
expectation: current design and plan digests, exact validator build, surface
tolerance, and the complete set of expected output IDs, recipe digests and mesh
digests. Reordering does not
change whether the receipt matches. A missing, stale, malformed, incomplete or
corrupt receipt never returns partial geometry. This only establishes byte
integrity and consistency with the expectation. An uploaded file can make
untrusted claims about validation. The reader does not grant access, approve
a build or attest that a stored mesh has passed manufacturing checks.

## Compatibility boundary

[#1843](https://github.com/prism3d-app/prism3d/issues/1843) tests a separate
receipt index and binary parts without changing existing `.cad` archives,
activation or the consumer. The storage and permission review for
[#1844](https://github.com/prism3d-app/prism3d/issues/1844) must specify how
the receipt and preview are packaged in one exact Library revision, how a
production reader obtains trusted expectations, and how save/undo treats an
older receipt. An old reader can already consume `result.json` on a newer design
version, so a version bump alone cannot make a preview safe for manufacturing.
An unverified preview must not enter the manufacturing path, even during
rollback. No old reader may silently substitute a preview for a missing
receipt with the new format.

The bounded SDK validator contract is documented at the
[pinned manufacturing handoff](https://github.com/prism3d-app/prism3d-cad/blob/eb857cf1c1ddc0b0f153fbcad8f0cd8e5db5caa1/docs/manufacturing.md).
The app owns the current design, authorizations and saved revision, and must
discard late output before adoption. A receipt does not enable a provider or
qualify a print job.
