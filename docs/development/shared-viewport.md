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
- The view says where the pointer is and never what is there. `viewport-point` has the place on the
  canvas in CSS pixels and whether it is a mouse, pen or touch, or nothing when the pointer leaves or
  drags. `viewport-click` comes when the primary button is pressed and let go without a drag. It adds
  Shift and the browser's click count. A press becomes a drag after 3 pixels, or 8 for a pen or finger.
  The owner uses `sight` to turn a place into a line through its own model, and a point into a place.
- An owner can opt into `boxSelection` for Shift+primary drag. `viewport-box` gives both endpoints
  in canvas coordinates; `done` means the button was released, and no detail means it was canceled.
  It neither moves the camera nor clicks. The owner draws the box and decides what it means.
- With `partContext` the canvas sends `viewport-context` at a native context click or from the center
  with Shift+F10 or the Context Menu key. A handler may prevent default; otherwise the browser keeps
  its own menu. Both opt-ins are off for Slicer.
- Set `marks` to draw over the bodies: `strokes` are lines and dots with a width in CSS pixels and
  optional dashes, and `tints` color some triangles of a visible body. Neither counts for Fit. Reuse a
  stroke's `points` array while its shape is the same, because the view uploads each array once.
- `appearance` changes presentation without replacing the bodies. An optional world-space plane
  clips surfaces and their marks on the same side. An owner can supply planar fill geometry to show
  material exposed by the cut; that geometry is not part of the scene bounds or the body list.
  See-through is also optional; Slicer uses the normal opaque presentation. CAD places its own
  controls beside Views and projects the arrow using `sight`, updating it on `viewport-camera`.
- `toolPanel` places an owner-supplied card below Views and the adjacent controls. The shared
  measurement card displays formatted values and copy actions; the viewport does not compute
  measurements or decide how owners select parts.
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

With each changed body the worker sends its topology, which triangles belong to each face, and the
lines of each edge. `apps/cad/web/src/select` uses these on the page, so that pointing does not wait
for a step that is being built:

- `pick.ts` finds what is at the pointer. A corner within reach wins over an edge, and an edge over a
  face by default. Clicks reject hidden geometry. The explicit context menu uses the same projected
  geometry to list parts along the sight line, front to back, without stopping at the first surface.
  Groups of triangles and edges far from the pointer are skipped by their bounds.
- `selection.ts` keeps what is selected, with the same references that steps save. After a rebuild it
  finds each part again by its reference (or a body's ID), and lets go of one that is hidden, missing
  or ambiguous. The Bodies list selects from the same topology and state as the view.
  `CadEditor.requestParts(kind)` limits clicks, menu choices and boxes to that kind until the tool
  releases its request. Regular clicks then toggle instead of replacing the selection.
- In **Measure**, a click adds a second part without Shift; choosing a third starts a new pair.
  A whole body is picked alone. Body size and volume, area, radius, edge length, angle and shortest
  distance between two trimmed parts come from the CAD worker, not the viewport's triangles or the
  parts' centers. The worker answers only angles defined by two straight edges or two flat faces.
  Requests identify the shown view and are read-only. The editor ignores results from a superseded
  selection or view.
- `box.ts` tests the projected triangles or segments against the rectangle. Left to right requires
  the whole part inside; right to left requires contact. Both require a place inside the box where
  the part is not covered. The box adds faces unless a tool requests a different kind.
- `names.ts` names parts after the standard views. The names are only for people and can change with
  the shape, so nothing saves or compares them.

A result saved in a file has no topology. Nothing on it can be picked until the design is built.

Section uses only view data: a standard plane or a flat-face anchor, a signed distance in mm,
and which side is kept. CAD intersects the visible tessellated bodies with the plane, closes the
contours and fills material between them without filling holes. It passes the results and the
clip plane to the viewport; the design worker is not asked to make or save a cut. The section
also works with a saved mesh, but a face anchor needs the built topology. Point and box selection
reject material removed by the plane; the fill can hide a part but is not itself a selectable face.

Slicer's worker projects and sends only the active plate. It keeps 3MF placements, printable
state, materials and warnings with the file session, reuses geometry for repeated occurrences,
and subtracts the known plate origin in each draw transform without changing the source matrix.
The page draws the plate outline and grid as lines, uses the plate bounds for Fit, and owns panel
motion, collapse and keyboard behavior. An accepted file can still contain a plate too large
to draw; its part list and imported settings remain usable.

Slicer's **Measure** uses the same card as CAD but not the solid-geometry query. It intersects the
clicked sight line with visible triangles on the active plate, applying the draw transform for each
occurrence and taking the frontmost hit. Point mode measures clicked locations; Edge picks a visible
boundary or crease segment; Face groups adjacent coplanar triangles, keeping the actual trimmed patch
and its holes. Mixed picks measure the shortest distance between their finite primitives, not between
their clicks or infinite supporting planes. Two edges or two faces also give the smaller angle.
Rim mode takes the nearest unambiguous outline loop on the clicked planar patch and validates
the full circle fit in placed millimetres. It does not infer diameter from an arbitrary triangle
edge, incomplete arc, or noncircular outline. All values are mesh-derived. Work is
triggered by a click, with the existing 100,000-triangle limit across visible occurrences and a separate
pair-work limit for shortest distances. A plate or geometry change discards the picks; toolpaths have
no Measure control. The measurement never changes the open file or its placements.

## Opening from Library

Projects owns `projects-choose-file`, which takes an extension set and a branch-tip or full-history
choice. The same authenticated Library listing filters projects server-side with `?extension=3mf,step`
(up to 16 plain extensions). CAD offers branch tips; Slicer offers saved revisions for 3MF, STL,
STEP/STP, CAD and text G-code. The chooser publishes a `SavedRevision` with the exact project and
revision IDs, not a mutable “latest” reference. Text G-code has a **Preview only** row inside the
same chooser. It never opens a plate editor. 3MF is examined for editable geometry only after
receiving the selected archive.

Slicer reads the authorized `/original` for that revision as a one-visit resource, aborts if the open
is cancelled, and gives the exact bytes to the existing model worker. Neither denial nor a missing
original falls back to a different revision or to a rebuilt archive. This path doesn't upload,
acquire an edit lock or change the project.

### Toolpath preview

The first increment of [#1163](https://github.com/prism3d-app/prism3d/issues/1163) opens one loose
`.gcode` Library revision in bundled Slicer and standalone Projects. Its
[opening](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=1392-20514)
and [preview](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=1507-1389016)
are read-only. The page retains the exact filename, project and sliced revision. The authorized
original GET is the only file read; no settings, printer, queue, engine, or job is consulted.
Projects' upload scanner identifies plausible sliced files for storage. It is not a modal parser
and a file passing that check does not imply it can be previewed.

For [#1138](https://github.com/prism3d-app/prism3d/issues/1138), a device text `.gcode` file
opens in that same read-only viewer. The caller passes the selected `File` directly to the
toolpath worker; no Projects API, writeable handle, upload or storage is involved. The device copy
never gets a revision label or a download action. **Back to files** ends the open,
terminates the worker and returns focus to **From this device**. A source which disappears
before it is read differs from one containing invalid G-code; both allow selecting another copy.
Supported suffixes for the two paths are the same. Binary G-code and sliced-only 3MF
still do not open in preview.

For a [local SDK completion](../../apps/slicer/web/src/local/plate.ts),
[`LocalPreview`](../../apps/slicer/web/src/local/preview.ts) takes the original result and
the plate number in that open model. It sends the checked `gcode` Blob directly to the same
worker, without an upload, download request or server job. Only a matching verified server
result can request the stock Orca U1 projection. Editing or reselecting that plate, reslicing,
cancellation and loss of access invalidate both pending and displayed previews. Closing just
the preview leaves the current slice available. The
[isolated browser test](../../e2e/apps/slicer/local-preview.browser.ts) uses a synthetic SDK
worker, not a released engine or a new editor action.

The Library response is capped while receiving it, even without a trustworthy length header.
A dedicated one-shot module worker reads UTF-8 input with ceilings of 16 MiB, 64 KiB per line,
750,000 lines, 250,000 deposited segments and 2,500 deposited layers. A session change, Cancel,
or replacement aborts the fetch or terminates the worker. Only one bounded draw packet is
transferred; the worker keeps neither a second geometry copy nor the file after finishing.
A delayed viewport publication is shared by successive opens; it never keeps a render packet
for a preview that was closed or replaced.

Preview interprets a Cartesian, metric, single-extruder subset with one explicit command and
space-separated decimal words per line: G0/G1, G21, explicit G90/G91
and M82/M83 modes, G92 E, and homing as loss of position (not a move to assumed coordinates).
Absolute travel establishes the starting axes; extrusion with unknown coordinates or ambiguous
extrusion mode cannot produce a line. Only explicit non-geometric commands are ignored. Unknown
commands, arcs, coordinate systems, unsupported extrusion and non-planar or decreasing deposition
heights refuse the whole preview instead of leaving a credible-looking partial path. Retraction
and Z hops update modal state but are not drawn. Planar deposition at a new higher Z
creates a layer. Recognized slicer purpose comments supply colors; unrecognized purposes are
shown as unclassified, not guessed from motion. This is a drawing of commanded deposition, not
a printer profile, bed boundary, simulation, or safety check.

Slicer owns an inclusive first and last layer (initially all layers) and derives a half-open segment interval of
each immutable line buffer. **Line type** filters show only the categories in the decoded
file. Hiding a type sets its draw count to zero without dropping its buffer. **Show all**
restores all types at the current layer. Changing these controls does not reread, parse,
upload geometry or move the camera. The shared view knows only independent segments, their colors and an optional
`lineRange` of `[start, end)` segment indices. An empty interval retains its geometry and bounds, and invalid
intervals refuse the snapshot. Fit frames the whole toolpath, not the selected layers. Without WebGL the source,
layer readout and authorized download remain usable. Malformed, unsupported, oversized and
inaccessible originals show distinct states; there is no fallback to another revision.

Each purpose batch carries one 32-bit ordinal per deposited segment, in original file order
(at most 1 MB across all batches). The owner validates that the batch ordinals cover each
layer's declared range exactly, without duplicates or skipped moves. A move selection applies
only to the last layer and resets to the end when the last layer changes. The view still draws
earlier layers in the selected range using the same buffers. The app finds the interval's end with a binary search
within each batch's slice for the layer; it does not rescan the toolpath while scrubbing.

**Speed** is available only when every deposit in the plain-text projection has an unambiguous
commanded feed. An explicit `F` on a supported `G1` sets the modal value in mm/min, including on
feed-only and non-depositing moves. An explicit `F` on `G0`, or a command that invalidates
position, requires a new `G1` feed before another deposit can be attributed. Missing feed on
any deposit hides Speed without refusing the drawing. This does not change accepted G-code
or apply to the verified server U1 projection.

The worker uses the full file's deposited feed extent to assign up to five equal-width bands.
Results shows only occupied bands, labeled by their actual feed extremes in mm/s; a constant
feed produces one exact value. These are commands in the file, not measured speeds or elapsed
time. Neither travel nor a layer, move or line filter participates in the scale.

**Filament** recolors the same geometry for a bounded subset of loose text G-code. OrcaSlicer
2.5.5 emits `; MANUAL_TOOL_CHANGE T<filament_id>` in manual mode (optionally followed by
` ; change extruder`); its own preview reads the tag as a filament selection when that mode is enabled.
See the pinned [writer](https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/GCodeWriter.cpp#L795-L830)
and [reader](https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/GCode/GCodeProcessor.cpp#L4687-L4694).
Slicer requires the matching version header, one complete config block with
`manual_filament_change = 1`, and explicit attribution before the first deposit. Only IDs 0 and 1
are supported, and both must have deposited moves. Missing, malformed or conflicting metadata
leaves the line-type drawing intact. These comments are labels in the file, not proof of producer
identity, material, spool color, inventory or printer state. The existing motion subset still applies:
executable tool selects, pause commands and macros are refused; the verified server U1 projection
remains single-filament.

The worker partitions purpose batches by the available attributions, with at most two filaments
and five speed bands per purpose (80 deposited batches across eight purposes). It transfers one
draw packet with no duplicate geometry and no per-move feed values. The owner validates the
ordered bands, unique purpose/filament/speed batches, and the existing layer, ordinal and travel
constraints. All three color modes reuse the same geometry, draw intervals, travel, filters and
camera. Travel keeps its original color.

**Travel** is an optional separate batch. Record only explicit G0/G1 movements with no E,
known endpoints at the current deposition height and nonzero horizontal displacement.
Commit a run only when a following deposited move confirms the same layer. Do not bridge
unknown position, changing Z or extruding moves that produced no deposited line. The worker
returns at most 25,000 travel segments (700,000 bytes) with the following deposition ordinal.
The app validates those associations before rendering and binary-searches both ends of the selected travel interval.
Travel never changes layer or deposition numbering. If it overflows its own limit or would
exceed the shared scene budget, show all deposited moves and explain the omission in Results.
An unanchored run does not count toward the limit, and a file without eligible travel
has neither a toggle nor a limit message.

BGCODE, toolpaths inside 3MF, printing, time and
filament estimates, fan coloring, seams, stale-slice
indicators, and editor controls for browser-engine results are follow-ups.

## Browser evidence

Build CAD, install the E2E workspace, and run the `editor-viewport.browser.ts` and
`shared-view.browser.ts` scenarios in the CAD app suite (`e2e/apps.config.ts`, with
`PRISM3D_BROWSER_APP=cad`). Set `PRISM3D_BROWSER_APP_PORT` to an unused loopback port to run alongside
another CAD checkout. The mesh timing attachment is frame-callback timing, not GPU presentation
time or a hardware frame-rate promise. It uses a separate, non-yielding producer to make the
scheduling boundary observable. It does not replace the [worker viewport proof](../../e2e/fixtures/viewport/README.md)
or the actual app integration tests.

For saved toolpaths, run the Slicer app browser suite (`PRISM3D_BROWSER_APP=slicer`), the
`draws the chosen saved G-code` case with `python3 -m tools.e2e.sandbox composed`, and the
installed-editor case in `sh e2e/run-projects-standalone.sh`. The packaged cases save a wider
revision while opening an earlier one and check both decoded positions and pixels. The
isolated toolpath cases include refusal, cancellation, no WebGL, and 30,000 and 210,000
segments. Their timing attachments measure browser frame callbacks, not presentation time.
The isolated file scenarios use the actual device picker and worker at laptop and tablet widths,
check refusal and replacement, and ensure opening makes no API request. Installed Workspace
and Workshop also exercise the device preview alongside the authorized Library flow.

If the host sandbox cannot launch Chromium, use the digest-pinned Chromium from
[`e2e/screenshots.yaml`](../../e2e/screenshots.yaml) as a separate Playwright server. Use a
unique container name and bind only to loopback. After installing `e2e/` with its frozen
lockfile, start the server from the repository root and leave it running for the tests:

```sh
docker run --rm --init --platform linux/amd64 --name prism3d-toolpath-browser \
  --shm-size=1gb -p 127.0.0.1::3000 \
  -v "$PWD/e2e/node_modules:/suite/node_modules:ro" -w /suite \
  "$(yq -r '.services.chromium.image' e2e/screenshots.yaml)" \
  node node_modules/playwright/cli.js run-server --host 0.0.0.0 --port 3000
```

For those same test commands, set `PW_TEST_CONNECT_WS_ENDPOINT` to `ws://` plus the
address from `docker port prism3d-toolpath-browser 3000/tcp` and a trailing `/`, and set
`PW_TEST_CONNECT_EXPOSE_NETWORK='<loopback>'`. The wrappers still own the disposable
Workshop and Projects servers. Stop only the browser container you started after testing.
