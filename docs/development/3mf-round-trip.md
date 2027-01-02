# Check a 3MF round-trip

## Browser readers

The [3MF reader](../../shared/web/src/model/three-mf.ts) is for local model
workers, not a replacement for Library's lossless store. It reads a `Blob`
without fetching anything. `ready` means the build can be displayed, **not**
that the mesh is a solid or that settings and toolpaths are valid. A package
with G-code and no build items has no editable geometry.

- The [ZIP reader](../../shared/web/src/archive.ts) also serves CAD. Each caller
  has its own limits. For 3MF, allow 512 MiB each for the file and expanded
  contents, 2,048 entries including folders, 1,024 UTF-8 bytes per path and
  1 MiB per relationship or content type table (8 MiB of relationships in
  total). Check every part's CRC, including parts the editor won't use.
  Stream model XML to the decoder and discard attachments, including G-code
  and images, as they're checked. Keep the original spelling of each path
  and up to 16 MiB total of XML, JSON, text and config sidecars.
- Refuse external relationships anywhere in the package, path traversal,
  ambiguous names, symlinks, encryption, and DTDs in package tables.
  ZIP names can contain spaces, literal percent signs and `#`. Decode URI
  escapes in references once, never in the ZIP name. Refuse encoded separators,
  double encoding, ZIP names containing `%` followed by two hex digits, and
  unescaped query or fragment delimiters in references.
  Return `unsafe`, `damaged` or `too-large` and the affected path when known.
- Follow the root model relationship and the Production extension's `path`
  references, never the order of the files. Each build item retains its
  object ID, document, index and printable flag. `BuildItem.components`
  lists direct occurrences in source order. `PlacedPart.component` indexes
  that list, even deep within a nested assembly. A mesh built directly
  is its own sole component. Its parts share indexed meshes.
  Multiply row vectors by the returned 4 by 3 matrices, in millimetres.
  When `mirrored` is set the winding is reversed. Sparse triangle attributes
  refer to the retained faces after skipping any collapsed triangles.
- The [geometry limits](../../shared/web/src/model/geometry.ts) allow three
  million source points, two million source triangles, 10,000 definitions
  and 20,000 references across all documents. Allow 32 levels of components
  and up to 20,000 references and 40 million triangles after instancing
  (twenty copies of a full-size mesh). Check transformed bounds per instance
  rather than visiting the same vertices over and over.
- Budget source names and metadata separately, up to 250,000 annotations
  and four million UTF-16 code units. [Face columns](../../shared/web/src/model/attributes.ts)
  hold up to eight million values across 32,768 columns, with 64 MiB total
  for UTF-8 names and values. A triangle tag may carry 2 MiB of paint
  above the normal 32 KiB tag limit. A full nine-level tree with four
  children per split and four hex digits per leaf fits in one attribute.
  This is a reader budget, not a claim about a slicer's maximum depth.
  The shared reader retains settings and paint codes as source data.
  A size refusal includes the budget that was exceeded.
- The [STL reader](../../shared/web/src/model/stl.ts) is shared with Library's
  preview. Bound the file before reading its bytes, and pass the maximum
  triangle count. Both ASCII and binary return XYZ triples in facet order;
  STL has no unit. A nonzero binary attribute word is reported, not interpreted
  as a particular producer's color. Join ASCII solids into one part and
  ignore stored normals and bytes after the declared binary facets. Reject
  incomplete facets and non-finite or out-of-range coordinates. Skip and count
  triangles that collapse at float32 precision. They still count against the
  input limit. A file with no usable triangles is damaged.

Run `bun test --preload ./shared/web/__tests__/setup.ts ./shared/web/src/model`
for invented packages and meshes, including refusal cases. The large case
generates four model parts with 200,000 total triangles and 288 MiB of
embedded toolpaths. It checks the returned placements and the retained
sidecars. A separate test reads a million painted faces and places forty
copies of the shared mesh. Neither test imposes a time threshold or proves
GPU performance.

## Opening a model in Slicer

The [Slicer page](../../apps/slicer/web/src/elements/page/page.ts) at `/workspace/slicer`
ships with Projects in Workshop and Workspace. It needs a signed-in profile
but no printer or slicing engine. **From this device** opens a file through a
read-only chooser; opening it does not upload the file or grant a writable
handle. **From Library** reads an exact authorized revision. A phone-width
visit doesn't show a file input; narrowing the window keeps an open copy.
An open model belongs to the document session. To keep edits beyond that
session, use an explicit [Library save](#preparing-a-library-save) or, on a
verified personal browser, [draft recovery](#browser-draft-records).

Both shells mount the same [plate editor](../../apps/slicer/web/src/elements/page/plate-editor.ts).
Keep [panel state](../../apps/slicer/web/src/elements/page/panels.ts) separate
from edits and job input. **Plates & parts** borrows the manual **Setup** space.
Its search reads item pages, not other plates’ geometry. A new search or edit
invalidates earlier results. **Full** makes the model area inert but keeps the
viewport mounted; changing height must not refit the camera, close an active
tool or turn a selection into a settings override.

The **Global** print bar uses the existing server profile choice. Show its
process, target, engine and execution location separately from the catalog
hardware and the file’s inert settings. A missing profile leaves editing
available. Never use printer sync as slice or save admission. See the
[mounted layout checks](../../e2e/apps/slicer/viewport.browser.ts) and
[server workflow](../../e2e/apps/slicer/server.browser.ts).

The [open model](../../apps/slicer/web/src/open/open-model.ts) starts a
dedicated module worker per file. Send the `Blob` and file name, not a
buffer allocated on the page. Keep geometry, settings and paint in that
worker. The first reply contains plate names and numbers, counts of items
and overhangs, and separate counts of warnings and notes. Request items or notices in pages
of 100. The editor requests items by stable plate ID and a zero-based offset;
the session resolves that ID to the imported worker plate number. Only
display labels are shortened (256 code units). The original data stays
intact.

The editor document owns plate locks and one history for plate, plan and
membership edits. A lock is metadata: changing or replaying it does not
invalidate preparation or slice results. Manual moves involving a locked plate
are staged for confirmation from either the part menu or a drop. A document
edit, undo or redo makes an outstanding move stale. Only the confirmed
transfer changes membership, including creation of a new unlocked destination
when requested. It invalidates just the two affected plate IDs.
[Arrange and overflow](slicer-arrange.md) honor plate locks and use the
[selected hardware geometry](../../apps/slicer/web/src/physical-target/sources.md)
when applicable; selecting hardware never repositions parts. Accepted
placements and locks persist in the [editable 3MF](#writing-an-editable-slicer-project).

- `ModelReader` uses the [runtime's OpenWork](../adr/0008-frontend-composition.md#one-worker-per-open-model-session)
  as the sole owner, even while reading. Opening another file closes the
  held Slicer session, including one opened on an earlier visit. Cancel
  and leave during a read also close it through `OpenWork.close`. This
  terminates its worker, settles pending requests and ignores late replies.
  A ready session stays open when leaving the page. The selected plate and
  dismissed groups belong to that copy, not its name. Refusals are released
  on leaving. A worker failure can be retried with the selected file.
- The worker marks affected parts independently of the grouped warning text.
  For STEP, keep the index of each solid with a shape warning before grouping
  repeated names. For 3MF, report `skippedFaces.length` once per affected
  mesh definition, not per copy. Match both paint and collapsed-face warnings
  to each placed part by document path and mesh ID, including assembly leaves.
  A mesh with no usable triangles still fails as damaged.
  STEP warnings come before its notes in the same paged sequence. For a model
  with warnings, defer the editor and its draw requests until **Continue with
  warnings**. The per-session review remains accessible from **Review items**
  and does not reread or rewrite the original. A note-only file goes straight
  to its plate. Dismissing notes doesn't remove warning marks. Asking for more
  items reads the next page, not the entire assembly.
- A changed or removed file can be `unreadable`: ask the person to
  choose it again. `capacity` means the browser couldn't handle the size
  or complexity of the operation. A `RangeError` alone cannot diagnose
  memory exhaustion. Other worker failures give `failed`, not a claim
  that the file is damaged. Opening another file starts fresh.
- A `.3mf` with only sliced data or a loose `.gcode` or `.bgcode` file returns
  `sliced`, not an editable session. The suffix is enough to refuse a loose
  toolpath here; it does not verify the content for printing.
  A `.cad` uses only [current saved bodies](cad-design-v1.md), in place
  on one plate. For `no-result` or `out-of-date`, open and save it in CAD.
  A `.stl` becomes one item. Allow 256 MiB and two million triangles before
  discarding collapsed facets. Two million binary facets fit; ASCII often
  reaches the byte limit first (at two million, only about 134 bytes per
  facet). The worker must hold the bytes, decoded text and output
  coordinates together. Report omitted facets and binary
  attributes. No reader centers, scales to fit or uploads a file.

Build and run the isolated page with `bun run --cwd apps/slicer/web build`
and `(cd e2e && PRISM3D_BROWSER_APP=slicer bunx playwright test -c apps.config.ts)`.
The Projects standalone and Workshop browser suites also open a real STEP.
Each editor builds its own standalone kernel asset. When assembling Workspace,
the [release build](../../host/web/vite.release.ts) verifies that the hashed
names and bytes match, then ships only CAD's copy. The host supplies its
ingress-aware directory to Slicer; the isolated app uses its own file.

### STEP exchange files

The [STEP reader](../../apps/slicer/web/src/open/step.ts) loads the
[shared CAD kernel](cad-design-v1.md#the-engine) only inside the model
worker, on demand for `.step` and `.stp`. OpenCascade's XCAF reader
converts lengths to millimetres. Follow the assembly tree, composing each
occurrence's rotation and translation. One solid gives one part. All the
parts stay in one file group on one plate, even when a part starts above
the plate. Use the occurrence name or the referenced part's name if
available. No recentering or arrangement happens here.

- Accept leading block comments, whitespace before the header semicolon
  and trailing NUL padding. Decode UTF-8 first, falling back to
  Windows-1252 for older files. Refuse embedded NULs and external
  `REFERENCE` sections. Never load an external part.
- Count loose faces, curves and points by kind and available name. The
  opening page groups loose surfaces by name and gives one note for all
  loose lines and points.
  A file with no solids gives `no-solids`. Do not stitch surfaces or
  discard a solid because the kernel's validity check fails. If a solid
  has no usable mesh, refuse the whole file with `invalid-solid`, its
  name and one-based number rather than opening an incomplete assembly.
- Start with 0.02 mm linear deflection. For the edge check only, compare
  positions rounded to a millionth of a millimetre. Count all uses of an
  edge in both directions, ignoring collapsed facets. A shared edge with
  two uses each way balances. Reverse the winding of an inside-out mesh
  after applying its placement.
- For missing faces or unbalanced edges, try 0.05 and then 0.1 mm. Mesh
  a fresh copy every time to avoid cached triangulation. A coarser mesh
  can replace the original only when it covers every face, balances every
  edge and agrees with the CAD volume to within 1%. Otherwise keep the
  original mesh. No hole filling is attempted.
- Estimate volume relative to the centre of the part's own bounds, since
  measuring an open surface from the world origin makes the result depend
  on its location. Report `step-shape` for a discrepancy above 5%, even
  with balanced edges. Otherwise report `step-gaps` for missing faces or
  unbalanced edges. Both notices identify the part. The estimate is for
  distinguishing warnings, not for display or deciding printability.
- Allow 64 MiB of STEP text, 32 levels below the root, 10,000 occurrences,
  1,000 solids, 100,000 faces, 500,000 edges and 500,000 vertices. Budget
  three million mesh points and two million triangles across the whole file.
  These checks apply before reading bytes, after kernel import and after
  drawing each solid respectively. They do not limit OpenCascade's internal
  allocations. Report exceeded limits or kernel memory exhaustion as
  `capacity`. Some small STEP files can keep the importer busy indefinitely,
  including stepcode's AP209 analysis file `ATS1-out.stp`. Cancel terminates
  the worker without waiting for the kernel to return. Verified in Chromium
  while `importXCAFFromSTEP` was running.

## Reading plates

The [Slicer reader](../../apps/slicer/web/src/import/plates.ts) keeps the
application string, the original transforms, and the file's own bed outline.
It reads Bambu Studio and OrcaSlicer project JSON and PrusaSlicer's
[`; key = value` project profile](https://github.com/prusa3d/PrusaSlicer/blob/9f8662ef847cab2fdfa0f72411a8ecc51c604d95/src/libslic3r/Format/3mf.cpp#L3637-L3678)
into inert source settings. The leading semicolon is part of PrusaSlicer's
option syntax, not a reason to skip the setting. A profile is not active merely
because it was in a file.
Malformed settings and unsupported values give notices naming the original
part. Ignore zero-area bed outlines for placement. JSON uses the standard
parser's last value for a repeated key. The reader neither runs scripts nor
opens paths named in settings.

- Select the profile and object table independently. When both formats are
  present for the same role, prefer `project_settings.config` over
  `Slic3r_PE.config` and `model_settings.config` over `Slic3r_PE_model.config`.
  Report each skipped file and the unsupported `PrusaSlicer3_project.json`
  by its original path. Keep their bytes in the source. Only infer Prusa
  beds when the selected profile is the INI, never just because the package
  contains one.
- Report unsupported layer settings by their original paths under `Metadata/`.
  [Bambu Studio](https://github.com/bambulab/BambuStudio/blob/f37d54a3179954f85202d52178d4ff7497bb61f5/src/libslic3r/Format/bbs_3mf.cpp#L182-L187)
  and [OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer/blob/fdafbc2e665aa0f83d5c2bd2e895c1853c92686e/src/libslic3r/Format/bbs_3mf.cpp#L240-L249)
  use `layer_heights_profile.txt`, `layer_config_ranges.xml` and
  `custom_gcode_per_layer.xml`. [PrusaSlicer](https://github.com/prusa3d/PrusaSlicer/blob/9f8662ef847cab2fdfa0f72411a8ecc51c604d95/src/libslic3r/Format/3mf.cpp#L90-L94)
  uses `Slic3r_PE_layer_heights_profile.txt`, `Prusa_Slicer_layer_config_ranges.xml`
  and `Prusa_Slicer_custom_gcode_per_print_z.xml`. Keep the bytes in the worker
  without interpreting them. A layer file alone identifies a slicer project,
  not a bed layout. Unrelated attachments are not layer settings.
- Also report numbered `machine_settings_`, `filament_settings_` and
  `process_settings_` config files directly under `Metadata/`, as written by
  [Bambu Studio](https://github.com/bambulab/BambuStudio/blob/f37d54a3179954f85202d52178d4ff7497bb61f5/src/libslic3r/Format/bbs_3mf.hpp#L33-L35)
  and [OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer/blob/fdafbc2e665aa0f83d5c2bd2e895c1853c92686e/src/libslic3r/Format/bbs_3mf.hpp#L45-L47).
  They don't replace `project_settings.config`. List those exporters' filament
  sequences, brim points and cut information, and PrusaSlicer's wipe-tower, cut,
  resin support and drain-hole files. Match normalized archive names, but
  show the original path. Leave output attachments and unrelated files alone.
- A plain model or an ordinary one-bed project opens as a single plate.
  `isSlicerProject` distinguishes a file with project or model settings
  from geometry alone. An application name by itself is not a project.
  A plain model can be far from the origin without a layout warning. Center
  its parts **as a group** when opening into the editor, not while reading
  the file. The reader never changes stored coordinates. G-code alongside a
  build does not make the editable geometry disappear.
- Bambu Studio and OrcaSlicer use `Metadata/model_settings.config`. Match
  each `object_id` **and** zero-based `instance_id` to the build in file
  order. Keep the plate name, number and settings. Keep unlisted objects
  together on a further plate with an unresolved position. Invalid or
  duplicate assignments mean the table cannot be trusted; retain all items
  together and report the table.
- For explicit plates use the [Bambu Studio](https://github.com/bambulab/BambuStudio/blob/master/src/slic3r/GUI/PartPlate.hpp)
  and [OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.5/src/slic3r/GUI/PartPlate.hpp)
  grid: round the square root of the total plate count **up** to get the
  number of columns. Step right by 120% of bed width and down by 120% of
  depth. Use the outline's bounding box even for round or notched beds.
  Plate one's origin is always zero. Later origins need bed dimensions.
  After a gap in plate numbers, preserve membership but leave subsequent
  origins unresolved rather than closing up the grid.
  An empty plate still has a position. Flag each overhang as outside;
  only report a [grid mismatch](https://github.com/OrcaSlicer/OrcaSlicer/issues/3852)
  if **none** of a later plate's parts overlap its expected bed at all.
  Keep their membership and relative positions even then.
- [PrusaSlicer 2.9](https://help.prusa3d.com/article/multiple-build-plates-on-prusaslicer_823894)
  infers up to nine beds from positions. Its [grid](https://github.com/prusa3d/PrusaSlicer/blob/version_2.9.2/src/libslic3r/MultipleBeds.cpp)
  grows toward positive X and Y, adding a right column then a top row.
  Both gaps are 30% of the bed diagonal, capped at 100 mm. Before 2.9,
  the beds formed one row with a gap of 20% of the bed width. Use the
  application version when known. Otherwise accept a multi-bed layout
  only if just one grid fits. A grid that misses any item is impossible;
  an ambiguous overlap in either remaining grid prevents inference.
  Both grids agree on the first bed. Each
  item must overlap exactly one bed. Keep an overhang on that bed and flag
  it as outside, even if it's the only item. If an item misses every bed
  or overlaps several, keep all positions together, flag outside items
  and report one unresolved layout. The bounding-box checks approximate
  the outline and transformed surfaces; they do not establish printability.

### Object and part settings

The [volume reader](../../apps/slicer/web/src/import/volumes.ts) keeps object
and volume settings separate from plate and project settings. Copies of
one build object share these records. Volume `part` indexes the instance's
parts, and `first` and `count` select triangles in the retained mesh. The
reader distinguishes solid parts, negative volumes, settings modifiers,
support blockers and support enforcers. It does not perform subtractions
or generate supports.

- In Bambu Studio and OrcaSlicer `model_settings.config`, pair each
  [part record](https://clonecore.net/docs/3mf-guide/metadata) with the
  direct component at the same position when the full sequence of IDs matches.
  Its mesh leaves share the same `component` index, role, name and settings.
  Copies can share a mesh or reuse an ID across documents while keeping
  independent settings and roles. For reordered or partial lists, match
  only IDs that occur once in each list. A missing component or ambiguous
  record leaves the object's roles unresolved. A missing role means an
  ordinary part; an explicit empty role is unsupported. If a build object
  ID occurs across documents, neither object settings nor plate assignments
  can identify the right object by number. Report the affected records
  instead of using the last occurrence.
- [OrcaSlicer writes Precise Seam helpers](https://github.com/OrcaSlicer/OrcaSlicer/blob/fdafbc2e665aa0f83d5c2bd2e895c1853c92686e/src/libslic3r/Format/bbs_3mf.cpp#L8440-L8446)
  as `modifier_part` with `precise_seam_type` metadata. Report them as
  unsupported modifiers, keeping their original fields without interpreting them.
- In PrusaSlicer `Metadata/Slic3r_PE_model.config`, `firstid` and `lastid`
  are inclusive, zero-based source triangle numbers. Apply
  [volume types](https://github.com/prusa3d/PrusaSlicer/issues/15694) even
  if the application name is missing. Translate the ranges using
  `skippedFaces`, the ascending source indices of collapsed triangles.
  Require complete, disjoint ranges on a single mesh. Keep a range of
  collapsed faces as a zero-count span without changing adjacent roles.
- Report unsupported roles, ambiguous matches and invalid ranges by object.
  Keep the geometry, but do not treat an unresolved modifier as a solid.
  A broken plate assignment doesn't erase valid modifiers, or vice versa.
  The table allows 256 plates, 20,000 instance records, 40,000 object and
  region records combined and 65,536 metadata fields.

### Reading paint

The [Slicer paint reader](../../apps/slicer/web/src/import/paint.ts)
validates sparse layers once per mesh, not once per placed copy. Read
filament, supports, seam and fuzzy skin independently. Bambu Studio and
OrcaSlicer use `paint_color`, `paint_supports`, `paint_seam` and
`paint_fuzzy_skin`. In the PrusaSlicer XML namespace the corresponding
names are `mmu_segmentation`, `custom_supports`, `custom_seam` and
`fuzzy_skin`. Resolve paint attributes and qualified metadata names using
the in-scope namespace, not the spelling of a prefix. Rebinding a prefix
doesn't replace an earlier layer. A channel isn't a profile: slot 3 is not a particular RGB
color, and reading these instructions doesn't generate supports.

Inside the worker, `visit` emits each
[split and leaf](https://github.com/prusa3d/PrusaSlicer/issues/5294)
in source traversal order. The face number refers to the retained mesh.
A split has one more child than the number of split sides. The edge
opposite the named vertex is split for one side and left intact for two.
Zero inherits the default. Other states identify a filament or mark an
area to enforce (1) or block (2). Empty attributes mean no paint. For
Bambu Studio and OrcaSlicer, a continuation digit extends the filament
range up to 32 (`EC` = 17, `0FC` = 18, `EFC` = 32). A second continuation
is already out of range. Use the separate
[extended slot encoding](https://github.com/perspektive3D/paintport/blob/main/docs/FORMAT.md)
for PrusaSlicer version 2 color painting. Don't collapse subdivisions
to one color. Count malformed faces by object and attribute, skip their
whole trees and keep the other faces. Report unsupported triangle fields
by name. The validation and visiting passes use the original column;
neither allocates a tree per triangle or recurses into untrusted data.

Run `bun test --preload ./shared/web/__tests__/setup.ts ./apps/slicer/web`
for generated projects. These tests check reading, not the behavior of a
desktop slicer or a printer.

### Editable document identity and history

[`OpenModel`](../../apps/slicer/web/src/open/open-model.ts) owns one
[document overlay](../../apps/slicer/web/src/open/editor-document.ts).
It pairs each imported plate number with a document-local editor ID once
and stores plate order separately. The editor numbers rows by current order.
Keep import numbers for source warnings and native history; use editor IDs for selection, plans and in-session
results. The worker still owns source geometry, part IDs, paint and settings.
Changing plate order or name does not rewrite the imported model.

`OpenModel.command`, `plans.select`, `edit`, `configure` and confirmed
`stageProcess` changes use the same
bounded undo history. A refused or unsubmitted command leaves it alone.
Edits that affect a slice advance the affected plate's revision and abort
its in-flight work. Pure ordering changes do not invalidate slice input.
Undoing plate deletion restores the plate and its plan, not an old result.

`editableSnapshot()` returns an in-process token for the immutable original
and a detached copy of the ordered overlay, including empty plates and
inactive plan settings. One manual physical target can be assigned to the
whole document. Its stable printer, surface and nozzle IDs share undo history,
but an edit neither moves parts nor changes an engine plan. Unknown IDs stay
stored, and unselected surface and nozzle IDs stay `null`.
A caller cannot pair an overlay with different bytes.
[`ModelReader.reopen`](../../apps/slicer/web/src/open/model-reader.ts)
reopens that source and overlay, starts a fresh history and does not reuse
results. Closing a model retires its result handles; leaving a page does not.
Library sources require the original access. If access is lost, reopening
from the Library reads the exact original again with verified credentials.
The token alone is an in-process boundary, not a save format or reload
recovery. [Editable 3MF](#writing-an-editable-slicer-project) and
[draft records](#browser-draft-records) provide separate persistence paths.
Neither a selected-plate [server job upload](slicer-jobs.md) nor an engine
invocation is the editable document.

Local capture and native preparation share one worker slot so they do not
copy large geometry concurrently. A newer request waits cancellably for an
obsolete worker reply to release the slot. Browsing the current plate does
not wait for that slot.

### Writing an editable Slicer project

[`OpenModel.writeEditable`](../../apps/slicer/web/src/open/open-model.ts)
captures the whole ordered document, including plates never loaded in the
viewport. It sends the overlay and inert source revision references to the
same browser worker that holds the immutable inputs. It returns a new 3MF
`Blob`, not an upload, revision, download action, engine input, or draft.
Projects still controls revision access and persistence.
[Save to Library](#preparing-a-library-save) owns the review and explicit
write; [browser draft recovery](#browser-draft-records) does not go through
the writer.

The file uses a standard Core 3MF build in millimeters. Each occurrence,
including each copy, is a build item whose component transforms are relative
to its editor plate. Geometry is reusable. Core readers can read the meshes
without the Slicer metadata, but see all populated plates' items together in
their plate-local coordinates. An all-empty document has an empty Core build,
not a dummy mesh or G-code entry.

`Metadata/prism3d-slicer.json` version 1 binds every Core build index and
its object ID exactly once to an ordered plate and records plate IDs and names, next identity
counters, locks, supported browser plans, an optional document-level
`physicalTarget` (`modelId`, `surfaceId`, `nozzleId`), optional `globalProcess`
overrides and per-source file names,
revision IDs and available 3MF credit and license metadata. On reopen this
is untrusted data, not a source of Library reads, authentication or engine
authority. An absent target means no manual printer was assigned; the reader
does not infer one from source settings or geometry. Bad versions, invalid
counts or references, malformed target IDs, and incomplete or duplicate
bindings refuse the open. The saved document opens as the clean
baseline without undo, redo, or slice results.

The writer supports plain STL meshes and compatible, single-model Core
3MF, including a Bambu/Orca plate table with resolved origins and simple
object `extruder` metadata. Other object and volume settings still require
loss review. It preserves supported face paint, a primary inert
project profile and app plan choices, material/layer edits and
machine/process/filament overrides. It does not treat those profiles as
validated slice inputs. Per-part overrides are attached to the editor's part
references, including copy identity. Moving a part carries only its local
overrides, not the source plate's global settings. Copying inherits the
source occurrence's overrides; removing a part removes only its own
overrides. The writer rebinds object and full-leaf overrides to the final
Core build indices, and refuses a setting it cannot bind to a real target.

STEP and CAD conversion uses the same placed meshes as the editor, including
each solid or saved CAD body. It keeps the source file name, the exact Library
revision when known, and plain-text STEP header authors when available. It does
not save parametric solids, CAD history, STEP assembly structure or other STEP
exchange metadata. The original bytes are unchanged.

The writer returns deterministic `review` entries without writing a file.
The caller can confirm known omissions: STEP/CAD conversion, ignored STEP
surfaces or wire geometry, STL material data, and recognized plate thumbnails
or finished toolpaths. Confirmation is bound to the reviewed document and its
source access. The worker checks the complete list again and returns
`converted` with the omissions, not `ready` (which means no reported loss).
Unknown extensions, object data, nested or cross-document components, mixed
paint versions, unplaced definitions, unverified origins and unresolved geometry
remain refusals even after confirmation. STL's stored normals are not used
in the mesh representation. Legacy slicer project metadata may remain readable
even when the writer cannot save the file.

The writer uses the same worker slot as plate preparation and caps output at
256 plates, 250,000 distinct vertices and 250,000 distinct faces,
32 MiB of Core XML and 4 MiB for the Slicer manifest, subject to the
readers' stricter per-field and expanded-build limits. Input ZIP scanning
is bounded by the existing importer. The worker verifies the generated
file through the ordinary importer before returning it. `too-large` and
`unavailable` are typed refusals. Editing, closing, or losing source access
invalidates a pending write (`stale`), and callers may cancel (`cancelled`).
A running worker operation still holds the slot until its reply or worker
termination; stale or cancelled output is not delivered as a file.

### Preparing a Library save

[`prepareLibrarySave`](../../apps/slicer/web/src/open/library-save.ts) is
the browser's review boundary, not a Library write. It describes the
whole-document transfer: a revision of the exact open Library 3MF, a new
3MF derived from the exact Library STL, STEP or CAD revision, or a device
copy that still needs an explicit project choice. It exposes a byte
supplier only after required removals are approved, and checks the same
document, login and source access again when the caller asks for the bytes.
The [Open & save flow](https://www.figma.com/design/M5ybfBmwgXVFpyKaE4ehn8?node-id=20-4709)
uses the published `projects-save-revision` and `projects-save-file` elements.
Projects grants the edit lease when a Library model opens. The editor
reinforces read-only mode when the lease is held elsewhere, and explicitly
rechecks the lease before writing. The same file and revision IDs go to
Projects; Slicer never substitutes a newer revision after a lock conflict.
Device saves choose an existing or new project before confirming a grouped
write. An STL, STEP, or CAD Library conversion creates a separate file in
the exact source project and records the source input and its inherited
credit in the same write.

When Projects returns a receipt for the reviewed bytes, that snapshot becomes
the discard baseline and the returned revision becomes the base of the next
save. Later local edits remain dirty. The Projects element and its in-memory
retry receipt stay with the open model. No project creation, upload or change
to the source is part of preparation. Browser draft recovery is separate.

### Browser draft records

The draft store for [#1921](https://github.com/prism3d-app/prism3d/issues/1921)
keeps the original device bytes, added device sources, and the editable overlay
(including the manual physical target) in IndexedDB. Library sources are exact
revision references, not cached geometry. Autosave does not call the 3MF writer
or Projects. It accepts changes only from an editor opened under the current
verified personal session. A record is visible to its profile for 24 hours
from the last edit; storage
operations remove expired records without a background timer. The index can
list recoverable drafts without loading their geometry.

Storage updates the index and payload in one transaction. Replacement and
discard compare the previously observed stamp, so a stale tab cannot overwrite
or remove another tab's newer draft. Recovery creates a session-scoped
`ModelReader.reopen` token; it does not restore undo history or toolpaths.
Library recovery checks the exact revision and current base against Projects,
and reads each exact source and the lock without a network write. **Start
editing** separately acquires the ordinary Projects edit lease. On lock conflict,
the saved base opens read-only and the draft is left intact. After an explicit
Save to Library, a later draft can still use the worker's original inputs while
keeping the new revision as its base and the saved overlay as its discard
checkpoint.

### Adding and moving part occurrences

Part commands identify a build occurrence by source ID, its original plate
and index. Source ID 0 is the original file; other IDs are allocated for
files read into the same worker. The document retains a sparse membership
edit (excluded original indices and added occurrence references), not
another copy of each mesh. A move publishes both plate changes in one
history entry. The worker uses a moved part's source plate-local transform,
not its position on a 3MF's multi-bed scene. If an origin is unverified,
the worker does not offer the corresponding edit.

Adding from Library uses the selected revision's original endpoint and
keeps its access lifetime; adding from the device stays local. Staging is
bounded and runs before a document command. Canceling discards staged
geometry; accepted sources stay available for undo. An in-process snapshot
keeps only the added sources referenced by its captured membership and
replays those exact bytes in source-ID order before reopening. Library
sources in an otherwise local model still belong to the authorized runtime.
The local snapshot can apply placement edits to original occurrences.
It uses the same occurrence check and plate-local transform as the preview
and editable writer. Apply the correction **after** composing the source
components and subtracting the bed origin, once per leaf. Duplicate or
unresolved corrections refuse the entire snapshot. Additions, copies,
removals and moves between plates still require new occurrence bindings:
local preparation refuses these changes until a supported editable file is
written and reopened. Native preparation cannot apply even a placement
edit and must never upload the old geometry in its place.

### Filament identity and routing

The plate's ordered filament profile pins define stable, zero-based slots.
Changing a swatch, physical tool or preset never renumbers them. Neither
profile names nor colors identify a slot. The editor displays one-based
numbers. Store sparse `filaments` by occurrence and write `filament` on the
corresponding Core build item, including an imported object default when
there is no override. At SDK capture, change only the solid default; the
whole-face paint list keeps precedence. A shared mesh is not an occurrence.

`PlateEdits.materials` maps these slots to zero-based physical tools.
`unassigned` disconnects a slot without shifting other slots or deleting
its last tool from the fixed-length SDK array. Refuse a disconnected slot
used by a part, face or active support role. No live feeder is required.
`supports` keeps the body and contact slot choices separate from process
presets, even when support is off. Only the trusted, exact profile offer
supplies the tool allowlists and reviewed native support keys. The SDK
resolves whether supports are enabled before a second validation applies
the one-based choices. Do not send a dormant override or promote these
choices to Global or a personal profile.

The [one-plate boundary](https://github.com/prism3d-app/prism3d-architecture/blob/main/docs/adr/0005-canonical-plate-contract.md)
is unchanged. The multicolor fixture tests the existing protocol, not
production engine availability. Neither an imported file nor `multiMaterial`
alone enables the editor. The fixed server path cannot consume these edits.

### Switching engines without rewriting the model

Use [`OpenModel.plans`](../../apps/slicer/web/src/open/plate-plans.ts) in the
existing Slicer session. `select` changes one plate, not a preference. Supply
the distribution ID, ordered filament count and an opaque key for the **exact**
[SDK selection](https://github.com/prism3d-app/prism3d-slicer/blob/main/docs/recipe-identity.md)
(protocol, upstream, build, target including nozzle, profiles and output format).
Never key by a display name, family or preset alone. `configure` stores the
machine, process, filament and sparse local overrides for that selection.
`edit` separately sets the plate's zero-based material-to-tool mapping and
layer ranges (each height applies from its Z until the next change). `read`
returns a copy. Foreign file settings stay inert in the model worker; never
copy them into an active namespace based on the generator string.

#### Project and plate process settings

Before choosing an engine, `reviewDraft(model, plate)` requires an exact
[bundled profile](../../apps/slicer/web/src/profiles/sources.md) for the
printer ID, nozzle diameter in microns and generic material. A diameter
choice is not a fitted part. Indexed speeds need an explicit flow variant.
`printSetup` stores the material ID and the exact serialized three-preset
snapshot, including origins, parent chains, definitions and release pins.
Only a fingerprint in the append-only adoption history allows decoding.
Keep unknown snapshots and their edits opaque on reopen. Never fetch,
rebind or execute a profile on import.

Resolve a part exception before its plate, Global, then the approved
process defaults. Zero and false are values. Reset removes only the
exception. A change that would leave a dependent setting without its
prerequisite must be corrected before it can be committed. Wall overlap
is relative to wall inset, not a percent of layer height or nozzle size.

Store sparse `draftProcess` maps on the document and individual plates in
the editable manifest. Attach part exceptions to the corresponding Core
build item and rebind them to occurrences on read. Omit empty maps.
Validate the allowed keys, scalar
types and authoring bounds on read; those bounds **do not** certify a
setting for a nozzle or build. Do not turn a draft into a native override
by matching its key. On first profile selection, compare the draft by
meaning, role, scope and units, then validate the proposed native settings
against the exact selection. Review resolved native differences first;
profile defaults themselves are never promoted to explicit overrides.
A fixed server profile cannot apply these
edits; refuse preparation instead of uploading the unedited source.

`plans.process(plate)` returns separate copies of the explicit Global and
plate values for the plate's exact selection. It returns nothing until a
selection is made. New plates inherit as soon as they select the same
combination. A different build, target, profile set or filament count has
its own namespace. Switching back restores the previous one. The project
never selects an engine or translates a native setting by matching its name.

Pass the trusted `describeLocal` result as `target` to
`plans.stageProcess({ plate, target, scope, key, value })`. Choose `global`
or `plate`. The anchor plate must still have that exact selection and the
value must fit the declared process field. Use `null` to remove an override,
not to copy the current parent value. Drop the returned function to cancel;
calling it commits one undo step only while the document is writable and
unchanged. The SDK still checks dependencies and resolves native defaults
and preset chains during validation. Neither an edit nor a saved setting
authorizes execution.

Store `globalProcess` once in the document, keyed by `selectionKey`, not on
every plate. The editable manifest and draft accept up to 256 nonempty
namespaces and 1 MiB of UTF-8 JSON in total. Omit the field when empty.
`read().overrides` and `configure` deal only in explicit plate and local
data. Merge Global under the plate's process values only for `prepare`;
leave object and leaf overrides sparse. Changing Global expires results
only for plates inheriting that key in that namespace. Explicitly setting
a plate to its Global value pins it for future changes without changing
today's SDK input. A printer report alone is not a document edit.

`prepare` requests one [snapshot](../../apps/slicer/web/src/open/plate-snapshot.ts),
not the server upload format or the viewport buffers. `iN` refers to source
build index N, not display order; `iN.pP.fF` identifies leaf occurrence P
and the volume's first retained face F. Shared spans reuse a mesh handle
within the request. Keep the composed transform separate from the triangle
bytes, subtracting the plate origin once. Translate one-based extruder and
whole-face paint assignments to zero-based material slots. Refuse a split
face, seam/support/fuzzy paint, unrepresentable volume, omitted geometry,
unresolved placement or uninterpreted layer sidecar rather than flatten it.
The original records and bytes remain available after refusal.

The app checks capabilities, scope, keys and references **before** calling
the host's local `validate`. That boundary must use the
[public SDK](https://github.com/prism3d-app/prism3d-slicer/blob/main/docs/sdk.md)
to check the exact selection, values, inheritance and dependencies, and bind
the checked recipe to the captured input digests. Keep the source revision
outside the SDK request. Pass the returned signal to subsequent work and
check `current()` before accepting output. A newer preparation, edit,
switch or close supersedes the old invocation, even after switching back.
An edit also invalidates that plate's pending or completed server result;
the plain server serializer cannot represent these plans.

The [projection tests](../../apps/slicer/web/src/open/__tests__/plate-plans.test.ts)
stop at validation. A representable modifier can be projected even though
the [editable writer](#writing-an-editable-slicer-project) refuses vendor
object and volume tables. Never save such a modifier as a solid.
The [local plate adapter](../../apps/slicer/web/src/local/plate.ts)
connects the same session to the pinned public SDK. The app workspace
already uses `@prism3d/slicer`, so the SDK is installed as
`@prism3d/slicer-sdk`. `describeLocal` normalizes trusted metadata without
opening a catalog or starting a worker. Use its `selection` for the plan,
not the verifier's combination digest alone: that digest excludes the
build. Only the host can supply the independently approved source for
the exact [slice-v1 pin](https://github.com/prism3d-app/prism3d-extensions/blob/b9fc6577a0f282d4cdd323e4928ddd48243ebe28/SLICE.md).

Call `slice` explicitly with a current [availability snapshot](slicer-availability.md),
the session and grant lifetime, a separate
cancel signal and a timeout per SDK request. The trusted source must
recheck eligibility, verify the selected catalog and inherited presets,
and honor the SDK signal at every access. Validation and execution each
resolve profiles; a changed recipe fails before worker dispatch. Before
using retained bytes, check `current()` and recheck authorization. The
returned Blob is untrusted data, not a verified server result.

Use [`localJobsFor(model)`](../../apps/slicer/web/src/local/jobs.ts) to keep local work
with an open model across editor visits. Read `busy` and `state(plate)` on attachment
and on each `subscribe(changed)` notification. Call the returned unsubscribe function
on detach; it does not cancel work. A plate is `idle`, `running` (percent is `null`
until reported), `refused` (with the adapter's reason) or `complete`.

`start(plate, choices)` takes the current
[browser engine choices](slicer-availability.md#host-summaries-for-settings-and-the-plate).
The document runtime must hold this model. The job resolves only the selection
already on the plate, never an engine passed by the editor or a default.
One job can run per model; another start while busy is ignored, not queued.
`cancel()` stops only that job. Retry explicitly. For a
[preview](shared-viewport.md#toolpath-preview), pass the original `completed(plate)`
result, not a copy. Retrying replaces that plate's prior attempt. Edits, engine
changes, model close and withdrawal of the associated lifetime discard affected
state and bytes; a sibling edit or failure leaves other current results alone.
No session storage, upload or server fallback is involved.

The [editable round trip](../../apps/slicer/web/src/local/__tests__/editable-round-trip.test.ts)
runs two signed test packages through the SDK and the real model worker.
It saves with B selected and reopens the 3MF bytes, not an in-memory
snapshot. A fresh validation of A reproduces its recipe when the Core
indices, geometry, edits, pins and settings are unchanged. This is not
result reuse: the new session starts at revision zero with no live jobs.
The source Library revision in the file is credit, not access to that
revision. The test also checks that a package without paint support
cannot read assets or flatten the model.

The [session tests](../../apps/slicer/web/src/local/__tests__/model.test.ts)
run a real model worker and a separate signed synthetic mesh echo in
Bun. The [two-package checks](../../apps/slicer/web/src/local/__tests__/plate.test.ts)
and [isolated Chromium scenarios](../../e2e/apps/slicer/local-plate.browser.ts)
share a test-only authority and host binding. Only the Bun tests replace
browser storage. Chromium checks selected package requests, cache loss,
explicit retry and interruption during progress. The host supplies test
profiles; the module echoes mesh bytes, not a toolpath. Neither shell
installs these grants or invokes this test binding. This does not prove
release composition, multipart orientation or engine qualification.
Keep `serial-v1` separate.
See [ADR 0034](../adr/0034-slicing.md#one-snapshot-per-plate) and
[ADR 0037](../adr/0037-slicing-sdk.md#the-plate-contract).

## Check Library storage

Before relying on part-level storage for Projects ([ADR 0023](../adr/0023-project-app.md), [#15](https://github.com/prism3d-app/prism3d/issues/15)), use one 3MF downloaded normally from MakerWorld and one from Printables. Use models you have permission to test. Keep the packages and any private listing details out of Git.

For each sample:

1. Open the original in a slicer that understands its project settings. Note the slicer and version, the plates and objects, their placements, and the settings the file carries.
2. Save a baseline copy without editing anything. Then move one object on a plate without editing its geometry and save a separate 3MF in the same slicer. The baseline separates changes made by the first save (such as adding default slicer settings) from changes made by moving the object.
3. Import each package into a project in Library on a local stack, then download it again. Projects stages every part under the SHA-256 of its bytes and checks each part's size and hash while rebuilding, so a download that completes has the original part paths and bytes. ZIP compression and container metadata can differ. [`apps/projects/service/tests/three_mf.rs`](../../apps/projects/service/tests/three_mf.rs) proves the same on fixtures, including reuse of a part saved under a new path. The download is checked against the stored manifest, not against your original file, so also compare the two packages yourself: run `unzip -v` on each and check that every part has the same name, length and CRC-32. Order and compressed size can differ.

4. Reopen the rebuilt files in the same slicer. Compare each one with its corresponding input. Check the same plates, objects, placements, and settings. Report any missing data or unexpected defaults even if the package check passed.

This check does not validate model semantics. Record results separately for each site; a slicer fixture can check the codec, but it does not count as a download from either site.

## First measurements

These were taken with a prototype of part storage, before the `project-service` codec replaced it. The original downloads and both saved revisions of each sample rebuilt with matching part paths and hashes. The table compares the two saves from the same slicer (before and after moving one object).

| Sample | Parts reused | New compressed payload | What changed |
| --- | ---: | ---: | --- |
| MakerWorld, saved as a Bambu-style project | 18 of 21 | 43,597 of 18,777,645 bytes (0.23%) | The mesh part was unchanged. Placement and two previews changed. |
| Printables, saved as a PrusaSlicer project | 4 of 7 | 945,486 of 946,356 bytes (99.91%) | Placement shares an XML part with the mesh. The parsed mesh was unchanged, but the whole part changed, along with settings and the thumbnail. |

Compressed sizes are from the slicers' ZIP entries, not from an object store. These two samples show why part-level deduplication should not promise savings for every revision: it works when the slicer separates geometry from placement.

Both original downloads also passed an import and download through Caddy, Projects, and a disposable RustFS bucket. The downloaded packages again matched every original part path and hash. Reopening those downloads in the slicer UI is a separate check and has not been verified.
