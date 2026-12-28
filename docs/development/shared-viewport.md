# Shared 3D viewport

CAD and Slicer use the same rendering and camera contract. The first consumer is CAD; Slicer
adopts it after its file-open screen is available. Neither app imports the other.

## Place and update the view

- Place `viewport-view` with `runtime.place("host", "viewport-view")`. This uses the same manifest,
  local stylesheet and lazy import as the app elements. A release without the editors does not
  register it. Its pixels, input bindings and controls are owned by `shared/web/src/viewport`.
- Give it `bodies`, a complete ordered draw snapshot using `ViewBody` in `@prism3d/shared/viewport`.
  Each body has a stable, app-owned ID branded by `bodyId`. Use right-handed, Z-up coordinates in
  millimetres, indexed `Float32Array` positions and `Uint32Array` triangles, or non-indexed triangle
  soup. Reuse immutable geometry objects across bodies or snapshots. Change `visible`,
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
store. Selection, measuring, topology and file I/O are outside the viewport.

For Slicer, project only the active plate in the app worker. Keep the 3MF placements, printable
state, materials and warnings with the file session. Reuse underlying mesh geometry for repeated
instances and give placements stable IDs. Convert the worker's placements into draw transforms
without rewriting the mesh. Use the selected plate's world bounds for Fit, and update insets and
panel motion, collapse and keyboard behavior in Slicer's layout. A file being acceptable to open
does not mean all of its geometry fits the viewport budget at once.

## Browser evidence

Build CAD, install the E2E workspace, and run the `editor-viewport.browser.ts` and
`shared-view.browser.ts` scenarios in the CAD app suite (`e2e/apps.config.ts`, with
`PRISM3D_BROWSER_APP=cad`). Set `PRISM3D_BROWSER_APP_PORT` to an unused loopback port to run alongside
another CAD checkout. The mesh timing attachment is frame-callback timing, not GPU presentation
time or a hardware frame-rate promise. It uses a separate, non-yielding producer to make the
scheduling boundary observable. It does not replace the [worker viewport proof](../../e2e/fixtures/viewport/README.md)
or the actual app integration tests.
