# Shared 3D viewport

CAD and Slicer use the same rendering and camera contract. Neither app imports the other.

## Place and update the view

- Place `viewport-view` with `runtime.place("host", "viewport-view")`. This uses the same manifest,
  local stylesheet and lazy import as the app elements. A release without the editors does not
  register it. Its pixels, input bindings and controls are owned by `shared/web/src/viewport`.
- Give it `bodies`, a complete ordered draw snapshot using `ViewBody` in `@prism3d/shared/viewport`.
  Each body has a stable, app-owned ID branded by `bodyId`. Use right-handed, Z-up coordinates in
  millimetres, indexed `Float32Array` positions and `Uint32Array` triangles, or non-indexed triangle
  soup. Non-indexed `lines` draws independent pairs of 3D points without lighting. Reuse
  immutable geometry objects across bodies or snapshots. Change `visible`,
  `highlighted`, transform, or geometry by publishing a new snapshot with the same body ID;
  none of these changes moves the camera.
- Supply `insets` in canvas CSS pixels to position controls and define usable space for Fit. Changing
  insets alone does not fit again. By default Fit uses the bounds of visible bodies; an owner can
  provide `fitBounds` for a named area such as a plate, even when it is empty. Fit retains angle;
  Reset restores the default angle before fitting. A `viewport-motion` event reports a boolean
  during navigation. Owners decide whether and when to fade their panels; the view never edits a part.
- On a disconnected view, event handlers, pending canvas work and GPU resources are released.
  WebGL restoration reuploads the current draw data without changing the camera. Load failure or
  too-large geometry does not prevent file actions. The app can check the same byte, body and
  triangle limits with `fitsScene` before cloning data from its worker.

## Model ownership

CAD keeps its model and mesh export buffers in the CAD worker. It sends changed draw buffers and
stable IDs only after a result changes, separately from progress and document metadata. Until then,
it keeps the last drawing. The page combines a fresh packet with unchanged geometry in its draw
store. That store also remembers which bodies the person hid, by ID, and marks them `visible: false`.
Hiding never reaches the worker, the design or the saved file. Selection, measuring, topology and file I/O are outside the viewport.

Slicer's worker projects and sends only the active plate. It keeps 3MF placements, printable
state, materials and warnings with the file session, reuses geometry for repeated occurrences,
and subtracts the known plate origin in each draw transform without changing the source matrix.
The page draws the plate outline and grid as lines, uses the plate bounds for Fit, and owns panel
motion, collapse and keyboard behavior. An accepted file can still contain a plate too large
to draw; its part list and imported settings remain usable.

## Opening from Library

Projects owns `projects-choose-file`, which takes an extension set and a branch-tip or full-history
choice. The same authenticated Library listing filters projects server-side with `?extension=3mf,step`
(up to 16 plain extensions). CAD offers branch tips; Slicer offers saved revisions for 3MF, STL,
STEP/STP and CAD. The chooser publishes a `SavedRevision` with the exact project and revision IDs,
not a mutable “latest” reference. Toolpaths are not editable inputs, and 3MF is examined for editable
geometry only after receiving the selected archive.

Slicer reads the authorized `/original` for that revision as a one-visit resource, aborts if the open
is cancelled, and gives the exact bytes to the existing model worker. Neither denial nor a missing
original falls back to a different revision or to a rebuilt archive. This path doesn't upload,
acquire an edit lock or change the project.

## Browser evidence

Build CAD, install the E2E workspace, and run the `editor-viewport.browser.ts` and
`shared-view.browser.ts` scenarios in the CAD app suite (`e2e/apps.config.ts`, with
`PRISM3D_BROWSER_APP=cad`). Set `PRISM3D_BROWSER_APP_PORT` to an unused loopback port to run alongside
another CAD checkout. The mesh timing attachment is frame-callback timing, not GPU presentation
time or a hardware frame-rate promise. It uses a separate, non-yielding producer to make the
scheduling boundary observable. It does not replace the [worker viewport proof](../../e2e/fixtures/viewport/README.md)
or the actual app integration tests.
