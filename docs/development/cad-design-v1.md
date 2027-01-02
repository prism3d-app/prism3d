# CAD design format and commands v1

How a CAD design is saved, how it changes, and what the engine must provide, for [#1208](https://github.com/prism3d-app/prism3d/issues/1208). [ADR 0033](../adr/0033-browser-cad.md) holds the decisions behind it.

Built, in `apps/cad/web/src/`: the design, formulas, commands and undo in `design/`, the `.cad` file in `package/`, the engine in `engine/`, rebuilding in `build/`, the open design in `session/`, its worker and handle in `open/` and the first screens in `elements/`. The real step types are not: each modeling feature adds its own to `step-types.ts`. The tests use stand-in step types.

Three parts stay separate:

- **The design** is plain data. It has no geometry engine, screen or browser API in it.
- **The commands** are the only way to change a design. The screen and the agent send the same ones.
- **The engine** turns a design into shapes. It runs in the design's [session worker](../adr/0008-frontend-composition.md#one-worker-per-open-model-session) and can be replaced without changing a saved design.

## The file

A design is one `.cad` file, a ZIP package. Projects stores it as a `source` file and does not look inside.

| Path | Content |
| --- | --- |
| `design.json` | The design |
| `result.json` | The last good result: its bodies, and the SHA-256 of the `design.json` it came from |
| `result/<sha256>` | The mesh of one or more of those bodies |
| `files/<sha256>` | Files the design needs to rebuild elsewhere: an imported model, a font or an SVG |

The result lets Library and the slicer show and use a design without starting the engine. It can be rebuilt, so it is never the source of a value. If its digest does not match `design.json`, for example because the newest step fails, say that the result is older than the design.

Treat every file as untrusted. Check the package, each path and each digest.
Before rebuilding or editing, CAD checks the whole of `design.json`. Refuse a
file that is damaged, too large, or expands past the limit, and say why. Never
run or fetch anything a design names.

| Limit | Size |
| --- | --- |
| The file, and everything in it once expanded | 512 MiB |
| `design.json` | 32 MiB |
| `result.json` | 4 MiB |
| Files in the package | 11,002: the two above, 10,000 meshes and 1,000 others |

A package holds nothing else. Any other path, a path listed twice, a wrong checksum or a file that does not match the digest it is named after makes it damaged. A package that breaks a limit cannot be saved either.

The [worker](../../apps/cad/web/src/open/worker-side.ts) reads the file, so a large one does not stop the page. It starts the engine only for a design that can be built.

A design in Library is chosen in [`projects-choose-file`](../../apps/projects/web/src/elements/choose-file/choose-file.ts), which Projects publishes. CAD gets the project and the exact revision from it, and [reads that revision's original bytes](../../apps/cad/web/src/open/saved-design.ts) from the Projects API. A design that is still opening when the person loses access, or when someone else signs in, is thrown away and never shown. A file that cannot be opened can still be downloaded as it is.

A result that cannot be read is left out and the design still opens, because the result can be built again and the design may be the only copy.

### A design that is not saved yet

A design that is not in Library, or that has changed since, is kept in IndexedDB as the same `.cad` file, with the profile that made it and the revision it changes. [`drafts/`](../../apps/cad/web/src/drafts/drafts.ts) stores and lists them.

- The worker writes it, not the page: first the design as soon as it changes, with the last good shapes, then again with its own once they are built. A design that was never changed is not written.
- **Open…** waits for the last write, for at most 10 seconds, and asks before it closes a design that could not be kept. When something else closes the design, such as signing out, its worker still gets that time.
- A write replaces only what the same open design wrote, or what it was opened from. Otherwise another tab has changed it, and both are kept.
- The tab asks before it closes from the moment something changes until that change is kept. When a write fails, the editor says so until a later write works.

### The first save

**Save** shows [`projects-save-file`](../../apps/projects/web/src/elements/save-file/save-file.ts), which Projects publishes, in a dialog of the page. Projects asks for the name and the project and does the transfer. CAD only gives the file.

- A save captures the design and its source files together. It waits for that revision's build, not a later edit's build. If the build fails or is superseded, the file can still hold the last good shapes, marked as older. The answer identifies the captured state.
- Once that state is in Library, the copy in this browser is discarded. If the design has changed since, or another tab has changed the same unsaved design, that copy stays.
- The form belongs to the open design and not to the page. A save goes on while the person is in another section.
- Every try uses the same import ID. Before it sends the design again, the form asks Library whether an earlier try arrived. If Library has it, that version is the one that was saved, even when the design has changed since.
- A new project goes to the default storage location, or to the only one that is available.
- The revision records `own_design` unless the design began as a file from the device.

### Saving a revision

**Save revision** shows [`projects-save-revision`](../../apps/projects/web/src/elements/save-revision/save-revision.ts) in the same dialog and starts it at once. It sends the design with the revision it was made from as the parent, so the service keeps its origin and credit.

- It reads the file's history first. When the parent already has a newer revision, it asks before it starts a branch. Someone can still save between that read and the upload. That also makes a branch, and CAD says so afterwards.
- A try whose answer never came may have been saved. The next one looks for a revision of that size with the same parent, and sends the same bytes under the same save ID to confirm it. The service answers with the revision it has and stores nothing.
- After a save, later changes are kept as changes to the new revision.
- CAD offers interrupted changes once each time the document loads, and again when the person opens the revision that they change. The list on the start screen always has them.

### Exporting

**More → Export…** writes chosen bodies as 3MF, STL or STEP. [`export.ts`](../../apps/cad/web/src/elements/editor/export.ts) owns the menu and the dialog; the worker writes the file, because only it holds the solids.

- The page asks with the number of the view it shows and the bodies by ID and name. The worker answers with the file and the bodies whose mesh does not close, or with nothing when that view is gone.
- A mesh comes from the exact solid at the chosen detail, not from the drawing. [`mesh.ts`](../../apps/cad/web/src/export/mesh.ts) joins the points the engine repeats between faces, and a mesh is watertight when every edge is then walked once in each direction. The dialog asks for the file as soon as the choices change, so it can say this before the file is taken.
- 3MF and STL are written in the chosen unit. STEP is always millimetres and holds the solids as they are.
- STEP is offered only for exact solids. A [step type](../../apps/cad/web/src/design/step-types.ts) that makes triangles says so with `mesh`, and a design with such a step that is on has the STEP choice disabled, with the reason beside it. An export that would start on STEP starts on 3MF. No step type sets `mesh` yet: importing a mesh ([#1226](https://github.com/prism3d-app/prism3d/issues/1226)) is the first that will.
- A design with changes since its revision exports that revision, so a file can always say which revision it is. [`export-source.ts`](../../apps/cad/web/src/elements/editor/export-source.ts) reads the revision from Library and builds it in a second worker that keeps nothing in this browser and takes no lock. It ends with the dialog.
- **Save to project** gives the file to [`projects-save-export`](../../apps/projects/web/src/elements/save-export/save-export.ts), which Projects publishes, with the revision it was made from and how it was made. Projects sends it with that revision as its derivation, as the next revision of the file of the same name in that project or as a new file beside the design, and says in the dialog how that went. CAD only gives the file and its name. The button is absent for a design that is in no project, or when Projects is not installed.
- The format last downloaded or saved to a project is remembered in this browser only. It is not a setting of the profile.
- A design that can only be viewed has no solids, so it cannot be exported yet.

### One editor at a time

A design that is in Library is [locked](README.md#files-in-a-saved-project) for the session that has it open, from the moment it opens or is first saved until it closes. [`editing.ts`](../../apps/cad/web/src/open/editing.ts) belongs to the open design and not to the page, so the lock stays while the person is in another section. A design that can only be viewed takes no lock.

- Each open design is its own session, also for the same person. The browser remembers the session's ID, so a tab that crashed gets its own lock back. Before a tab uses a remembered ID, it asks the other tabs whether one of them still does.
- Commands, pointer, wheel and key events count as activity and renew the lock, at most every five minutes. A session whose lock ran out takes it again with the next change. If someone else has it by then, the design becomes read-only and the unsaved changes stay in the browser.
- While someone else has the lock, no command, undo or redo runs. The page looks every 15 seconds whether they have finished. It then says so and which revision is newest, and waits. **Start editing** opens the newest revision and takes the lock. When the person has unsaved changes it keeps those instead, and saving them starts a branch if there is a newer revision.
- When Library does not answer, the person can edit. Library checks the lock again when they save.
- Leaving the page releases the lock. A page that the browser brings back takes it again.

### Reading a shape without rebuilding

The [shared package reader](../../shared/web/src/cad/package.ts) exposes
`readSavedBodies` from `@prism3d/shared/cad` to a local worker. Use it when
the consumer cannot rebuild the design, as in Slicer. It verifies the saved
meshes and compares the digest of the original design bytes, not a reserialized
copy. It reads only the format, version and body names from the design, never
the meaning of a step or formula. CAD owns that interpretation.

- Use each result body separately, in result order. Its coordinates already
  include its placement in millimetres, even when the design displays inches.
  Match names by ID. A missing name or newer design format gives `null`;
  supply a plain name for display, not the ID.
- `no-result` means the design has no finished bodies. Open and save it in CAD.
  `out-of-date` means the design changed since those bodies were built. Fix
  any failed step in CAD and save it first. Neither case returns meshes.
  A corrupt result is `damaged`, not an empty design. CAD can still recover
  the design itself as described above.
- Count each placement against the consumer's drawing budget even if several
  bodies share the same mesh. The package reader enforces file and expansion
  limits, not the capacity of a particular renderer.

Do not use the browser's own SHA-256 or `crypto.randomUUID` here. Browsers offer them only over HTTPS, and many home networks open Prism3D over plain HTTP.

### `result.json`

```json
{
  "version": 1,
  "design": "<sha256 of design.json>",
  "bodies": [{ "id": "s_52de/1", "points": 8, "triangles": 12, "mesh": "<sha256>" }]
}
```

A mesh is its points and then its triangles, with no header. A point is x, y and z in millimetres, as 32-bit floats. A triangle is the numbers of its three points, counted from 0, as 32-bit whole numbers. Both are stored smallest byte first.

### `design.json`

```json
{
  "format": "prism3d.design",
  "version": 1,
  "units": "mm",
  "parameters": [
    { "id": "p_7f3a", "name": "wall", "kind": "length", "value": "2 mm", "note": "Case walls" }
  ],
  "steps": [
    { "id": "s_19bc", "type": "sketch", "version": 1, "name": "Base", "enabled": true, "madeBy": "person", "input": {
      "plane": "xy", "x": "0 mm", "y": "0 mm", "width": "48 mm", "height": "28 mm"
    } },
    { "id": "s_52de", "type": "extrude", "version": 1, "name": "Body", "enabled": true, "madeBy": "agent", "input": {
      "profile": { "kind": "step", "step": "s_19bc" }, "distance": "wall * 5"
    } }
  ],
  "bodies": [{ "id": "s_52de/1", "name": "Lid" }]
}
```

- `units` is `mm` or `in`. It sets what the screen shows and assumes when a person types a bare number. Changing it never changes a size.
- An ID is random, never reused and never shown. A name is for people, and can change.
- A design holds at most 500 parameters, 2,000 steps and 10,000 body names. A name has at most 100 characters and a note 1,000.
- `madeBy` is `person` or `agent`. The revision records who saved it.
- What is hidden or selected, and the camera, are not part of a design.
- Undo history is not saved.

A file with a newer `version` opens to its last result and cannot be changed. An older one is converted when it opens. The conversion is saved only when the person saves.

## Sizes and formulas

Every size, angle and count is a formula, saved as text: `12 mm`, `wall * 2 + 0.2 mm`, `45 deg`, `6`.

- A value has a kind: `length`, `angle` or `number`. A formula must produce the kind its field needs. `wall + 45 deg` is refused, and so is `5` for a length. The screen adds the unit a person leaves out. The agent must send it.
- The units are `mm`, `cm`, `in` and `deg`. A formula has at most 500 characters.
- Formulas have numbers, units, parameter names, `+ - * /`, brackets and a fixed list of functions: `min`, `max`, `abs`, `round`, `floor`, `ceil`, `sqrt`, `sin`, `cos` and `tan`. There is nothing else to call. `round`, `floor` and `ceil` take a plain number, because rounding a length depends on its unit: write `round(wall / 1 mm) * 1 mm`.
- A formula that refers to itself, directly or through another parameter, is refused.
- Parameter names are unique, whatever their capitals. Renaming one rewrites every formula that uses it, in the same change.
- Results are kept in millimetres and degrees. A result that is not a finite number is refused.

### Editing named sizes

The editor's **Sizes** section opens a card beside the tree. The add and edit forms send the existing
parameter commands to the design worker. A rename and a value change in the same form submission are
one `parameter.change` and one undo entry. The command preserves the parameter ID and rewrites matching
references in parameter formulas and step formula fields. Direct and transitive dependents are evaluated
against the changed design; rebuilding starts where the evaluated step inputs first differ. Moving a
parameter changes its position in `design.parameters`, not the formula results or the model.

Deleting a parameter that is still referenced does not commit a change. The card reports direct uses
with the owning size or step, the field (a friendly label such as **Depth** or an exact schema path),
and the saved formula. **Open formula** opens the dependent size; **Open depth** opens and focuses
the existing fixed-depth editor. A site without a matching editor stays visible as a reference, not
a jump to a different field.

The fixed-depth editor keeps the source formula separate from the evaluated value in design units.
An invalid formula keeps the draft and the last good geometry. Enter or leaving a changed fixed-depth
field uses the same commit path, whether it was opened from the step tree or from a size use.

## Steps

Steps run in order. A step may use only what earlier steps made. Turning a step off skips it, so a later step cannot use what it made.

Renaming from the Steps tree sends a name-only `step.change`. The step ID and inputs stay the same,
so references and evaluated geometry stay the same. The change is one ordinary undo entry.

Turn off and Turn back on send an enabled-only `step.change`. The turn-off dialog uses the
same newly-broken dependency check as the command. Confirmation is bound to the design state
the dialog reviewed; only confirmation with listed consequences can opt into `allowBroken`.
The disabled step stays in history with its inputs unchanged. A failed rebuild keeps the last
good result visible, and the imported fixed first step cannot be turned off.

Delete uses the same revision-bound dependency confirmation. `step.remove` removes only
the chosen step and its body names. Later steps and their references stay in the design.
Undo restores the original step, source attachments, and body names. A fixed imported
first step can be removed, including when its attachment is missing.

The Move dialog checks the selected destination with the same step-order and dependency
rules as `step.move`. Unsafe destinations cannot be applied from the editor; it never
sends `allowBroken` for a move. Successful moves keep step IDs, inputs, and body names,
and enter history as one undoable command.

Viewing after a step asks the worker for a standalone drawing at that layer of the current
published build. Disabled steps use the previous enabled layer. The builder retains published
prefixes until the next successful publication so a failed rebuild cannot replace the shapes
used by an Undo that restores the last good build. The editor shows the earlier drawing
separately, without writing history or changing what would be packed.

When a sketch is started from a history view, its draft keeps the next step's
ID and the reviewed design number. The existing `step.add` command takes that ID as
`before`, making insertion one history change. A stale draft can neither insert at a
different position nor append at the end. History sketches do not project edges from the
current model or add another sketch through Offset or Mirror. Face-backed insertion
uses the prefix drawing's named topology and face frame. It does not read the published
selection or a later instance of the same body.

`type` and `version` say how to read `input`. A built-in type is one word. A plugin's type is `<plugin>/<type>`. The feature that adds a type writes down its inputs here before building it, and gives it a new `version` when their meaning changes. In code, a type is its fields and a `run` function, made with `buildStep`. `run` gets the input with its formulas worked out.

| Type | Feature |
| --- | --- |
| `sketch`, `plane` | [#1213](https://github.com/prism3d-app/prism3d/issues/1213), [#1214](https://github.com/prism3d-app/prism3d/issues/1214) |
| `extrude`, `revolve` | [#1215](https://github.com/prism3d-app/prism3d/issues/1215) |
| `sweep`, `blend` | [#1216](https://github.com/prism3d-app/prism3d/issues/1216) |
| `round`, `bevel`, `shell`, `taper` | [#1217](https://github.com/prism3d-app/prism3d/issues/1217) |
| `hole`, `thread` | [#1218](https://github.com/prism3d-app/prism3d/issues/1218) |
| `pattern`, `mirror` | [#1219](https://github.com/prism3d-app/prism3d/issues/1219) |
| `move`, `combine`, `split` | [#1220](https://github.com/prism3d-app/prism3d/issues/1220) |
| `text`, `artwork` | [#1221](https://github.com/prism3d-app/prism3d/issues/1221) |
| `import` | [#1226](https://github.com/prism3d-app/prism3d/issues/1226) |
| `evaluation` v1 | Stores an adopted evaluation; no executor in this release ([#1821](https://github.com/prism3d-app/prism3d/issues/1821)) |

Cutting and joining are not types. A step that makes a solid says what to do with it: start a new body, join, cut, or keep the overlap.

### Revolve a profile

The native `revolve` version 1 step makes one new solid, `<step>/1`. Its `profile` is a reference
to an earlier closed sketch, `axis` is a sketch-item or named model-edge reference, and `angle`
is an angle formula greater than 0° and at most 360°. Construction lines remain separate from
the outline: the step can use one as its axis without closing or modifying the sketch.

Only a straight axis in the profile's plane is supported. A sketch line follows its authored
direction. For an unordered model-edge reference, the directed line runs from the earlier endpoint
in design X, Y, Z order to the later one; kernel enumeration does not set the direction. The
solid sweeps about this line by the right-hand rule. An axis can touch the profile but cannot cross
it. Lost or unsuitable axes and invalid profiles or angles leave the last good model in view.
Partial turns name the `start` and `end` caps; full turns have neither. Generated walls carry
their sketch-item origins. The worker uses the same native step for a separate preview of the
current build. When reopening a step it resolves the axis against the geometry immediately before
that step, not against the final model. The preview retains no solid and cannot edit history.
The Revolve editor holds a draft against the current design revision. Its angular handle or
formula field changes only that draft, with one preview in flight and no presentation of stale
replies. A valid preview is checked again against the current revision before the editor sends
one `step.add` or `step.change`. The worker still builds the step from its exact references;
the display mesh is never its source. Escape cancels before the edit is sent.

### Importing STEP

The worker opens a STEP file as one fixed, enabled `import` version 1 step at the start of a new design.
Its `file` is the SHA-256 of the original bytes. The bytes stay in the existing `.cad` attachment;
the result mesh is not a source for modeling. Rebuilding reads the placed solids in millimetres
without recovering the source app's history. Each body ID is `<step>/<ordinal>` in the v1 reader's
root, occurrence and solid order for those immutable bytes. Preserve that order for v1 when changing
the reader; never infer identity from a body's size or position. A source face is named
`<step>/import/<body-ordinal-base36>_<signature>` before tessellation. The signature is the first
28 hex digits of the SHA-256 of the placed face's binary B-rep from the pinned kernel, including
its trims. Faces with the same signature on the same body are all left unnamed. Naming is bounded
separately from reading the solids: budget exhaustion can leave bodies usable without named
faces. Do not change this identity rule in place when upgrading the reader or serializer. If the
same reference cannot be resolved, report it as missing rather than trying a nearby face.
Boolean history carries these names like other face names, allowing edges and corners to be
referenced when all their supporting faces have names.
Normal commands cannot replace the attachment, disable the import step, or move another step before it.
They can rename or remove the step subject to the usual dependency checks.

**From this device** sends `.step` and `.stp` files to a worker for inspection. The summary shows
declared length units when they can be identified, bounds in millimetres and the number of placed
solids. An unrecognized or mixed declaration is not treated as a manual scale change. Cancelling
inspection discards the candidate. **Edit on top** starts a new design with those already-read
solids and the original bytes; only then can the worker keep a draft. Save writes a `.cad` file
without changing the STEP source.

The built-in `sketch` version 2 has `plane` (`xy`, `xz`, or `yz`), `shape`, and the length formulas
`x` and `y` along the plane's local axes. A `rectangle` uses `x` and `y` for its lower-left corner
and has `width` and `height`. A `circle` uses them for its center and has `diameter`. Sizes are
positive lengths; the step must produce a noncollapsed outline. The rectangle's four line IDs and
the circle's `rim` ID stay stable as they move or resize. Version 1 has the rectangle fields without
`shape` and can still be opened and edited. Both versions make closed profiles, not bodies.
Finishing uses `step.add` or `step.change`; unfinished input stays on the page, not in history or the package.

Version 3 accepts an optional `face`, a reference to a single earlier named planar face. With a face
reference, `plane` specifies the stable world-axis orientation seed, not a plane to fall back to.
At rebuild the frame uses the outward normal, the seed's first axis projected into the face, and
the cross product for the second axis. Its origin is the world origin projected onto the face.
Sketch coordinates live in this frame, so removing material from the same face does not move their
origin tangentially. A missing, ambiguous, nonplanar, or degenerate support fails the step instead
of moving it. Preview geometry uses the resolved frame from the current successful build; the
frame itself and the face's drawing outline are not saved. Imported faces without persistent names
are not eligible.

Version 4 keeps the version 3 rectangle and circle fields and adds `shape: "line"`. Its `x` and `y`
length formulas locate the first point on the same plane or face frame. `segments` is one to 128
ordered `{ id, length, angle }` entries. Each entry starts at the previous endpoint and advances
by a positive length at the given angle, in degrees counterclockwise from the first sketch axis.
The optional `close` field explicitly closes the chain and supplies the ID of the final line if
the endpoints need to be joined. Without it, the chain remains open even when its endpoints
already meet. IDs are
unique to the sketch, use 1–32 lowercase letters, digits or underscores, and stay unchanged when
the sketch is saved, reopened or continued. They name the corresponding side faces on extrusion.
Editing a version 1, 2 or 3 sketch keeps its original version.

A line step can store an open or unusable outline without making a body. Individual lines must
have finite, noncollapsed geometry. Preview and rebuild (including Cut) use the same solid
eligibility rule: a line profile must be a simple closed loop, with no nonadjacent contact or
intersection, retracing, or collapsed area. The kernel is not asked to fix or close a chain.

Version 5 adds `shape: "path"` for mixed lines and center arcs and retains the earlier rectangle,
circle and line inputs. A path's `segments` have stable IDs. A `line` segment has `length` and
`angle` formulas; an `arc` segment has `radius`, `start`, and signed `sweep` formulas, with angles
in degrees and a nonzero sweep smaller than a full turn. The first `x`, `y` point is the first arc's
center if the path starts with an arc, or the first line's start otherwise. Subsequent arc centers
are derived from the connected start and their radial angle and radius. `close` explicitly makes
the chain closed, using a last line where necessary. Arc side faces keep their segment IDs.

Closed mixed profiles follow the same simple, nondegenerate outline rule as lines. Display paths
and picking do not change the saved geometry or the exact circular edge used by the solid model.

Version 6 adds `shape: "slot"` and keeps the existing sketch inputs. A slot saves the first end
center as `x`, `y`, the positive center-to-center `spacing`, the positive `width`, and the `angle`
of the axis in degrees from the first sketch axis. These are formulas. The overall length is
derived as spacing plus width, not saved. Two straight sides and two exact semicircles form
one closed outline, with stable side IDs on rebuild.

Version 7 adds optional `rounds` to rectangles, line chains and mixed paths. Each entry keeps
the incoming straight edge ID `after`, a new arc `id`, and a length formula `radius`. On rebuild,
CAD trims the two original straight edges and inserts an exact tangent arc; their source formulas
and IDs don't change. Adjacent rounds cannot consume the whole shared edge, and a rounded
closed outline must still pass the solid eligibility check. This does not add solver constraints.

Rounding an older sketch explicitly updates that step to version 7 in the same `step.change`
as the replacement input. A normal edit does not upgrade a step. An explicit `version` requires
a complete input for a supported higher version of the same type; undo restores both the old
version and its input.

Version 8 adds `shape: "polygon"`. The length formulas `x`, `y` locate the center and `radius`
sets its distance to each vertex. The angle formula `angle` locates the first vertex
counterclockwise from the first sketch axis, and `sides` evaluates to an integer from 3 to 64.
The edges form one closed regular outline. Edge IDs follow the vertex order and are stable
when center, radius, or orientation changes; changing the count adds or removes ordinal edges.

Version 9 adds `kind: "bezier"` to the segments of a `path` and keeps the other inputs. A cubic
Bézier segment starts where the chain is and has six length formulas: `startHandleX`,
`startHandleY`, `endHandleX`, `endHandleY`, `endX` and `endY`. They are positions in the sketch
plane, not offsets, so later line and arc segments follow a moved end. A path that starts with a
curve uses `x`, `y` as its start. The curve is built and extruded as an exact cubic and its side
face keeps the segment ID; only drawings and previews sample it. A closed outline refuses a curve
that loops, has a cusp, crosses or touches another segment away from their shared ends, or leaves
a join back along its neighbour. Curve ends cannot be rounded. Adding a curve to an older path
updates that step to version 9 in the same `step.change`, as rounding does for version 7.

Version 10 adds an optional `placement` to a sketch on a base plane: the length formula `distance`,
the angle formula `angle` and `axis`, which is `across` or `up`. The base plane first turns by
`angle`, right-handed, about its own across or up axis through the design origin. It then moves
`distance` along its turned direction. The sketch's `x`, `y` and other inputs are positions on that
plane, so they do not change when it moves. A step with both `placement` and `face` is invalid,
because a face already fixes the frame. The build puts the resulting frame on the sketch, and
Extrude, cuts and the drawn outline all use it. Quarter turns are exact. A sketch without
`placement` is on its base plane, and the editor saves none when the distance is zero and the angle
is a whole number of turns. Placing an older sketch updates that step to version 10 in the same
`step.change`.

Version 11 adds an optional `construction` list of one to 64 straight guides to any sketch. Each has
an `id`, unique in the list, and the length formulas `startX`, `startY`, `endX` and `endY`, which
are positions in the sketch plane. Construction lines are not curves of the profile: they are not
checked for an open, crossing or degenerate outline, they are not extruded, and no face or edge is
named after them. The editor draws them on the sketch canvas only. A construction line whose ends
coincide fails the sketch step as `impossible`, so a mistake in a guide is not saved silently.
Adding construction lines to an older sketch updates that step to version 11 in the same
`step.change`.

Version 12 adds an optional `projections` list of one to 64 model edges to any sketch. Each has an
`id` and an `edge` reference, and both are unique in the list. Only the reference is saved. On every
build the step finds the edge among the bodies left by earlier steps and drops its exact curve
straight onto the sketch plane: a straight edge becomes a line, and a circular edge becomes a circle
or an arc when the plane's normal is parallel to the circle's axis. The result is kept with the
built sketch as `projected` curves, apart from the profile, so it is not checked as an outline,
extruded or named. An edge that is not found fails the step as `missing`, and one that could be
several as `ambiguous`; an edge that is found but has no exact line, circle or arc on the plane
fails it as `projection`. Each failure names `input.projections.<n>.edge`, and the step never binds
to another edge or approximates the curve. The engine reports the same exact edge curves with each
body's drawing, so the editor offers and draws projections with the function the build uses.
Adding projections to an older sketch updates that step to version 12 in the same `step.change`.

Version 13 adds two optional fields on rectangles only. `driving` is `width`, `height` or `both`;
omitting it means both extents were picked. Typing an extent makes its existing length formula
drive that axis. A second pick chooses the quadrant and supplies only the remaining extents.
`anchor: "origin"` fixes the lower-left corner in sketch coordinates and requires `x` and `y`
to be `0 mm`. Zero coordinates alone do not imply an anchor. Editing an older rectangle to add
either field upgrades its version in the same command. The four side IDs are unchanged.

The editor translates the rectangle from its original corner plus the pointer displacement in
sketch coordinates. Preview frames never accumulate rounding error or enter history. Cancelling
the drag restores the initial corner; release changes just the draft. Only plain numeric coordinates
are draggable or anchorable, so moving never silently replaces a coordinate expression. A rectangle
with both dimensions driven still has two translational freedoms until explicitly anchored.

**Dimension** edits a formula in the unfinished sketch, not a second copy of the geometry.
The canvas and keyboard list point to the same profile items. Opposite rectangle edges share
one width or height, even when rounds shorten the visible segments. A circle's rim selects its
diameter, and a center arc selects the radius of its source segment by ID, not a generated round.
The chooser uses evaluated positive length parameters for display and inserts the name as the
formula. Preview resolves the whole sketch against the draft's parameter snapshot. An invalid
value leaves the original outline in place. Set dimension returns to drawing; only Finish sketch
issues the normal command, with the same revision and read-only checks as other sketch edits.

Version 14 lets each straight segment in a `line` or `path` record `driving` (`length`, `angle`
or `both`). An omitted field means neither value was explicitly driven. An optional `axis` is
`horizontal` with an exact `0 deg` or `180 deg`, or `vertical` with `90 deg` or `-90 deg`.
An axis and a driving angle cannot coexist, even if the angle happens to match today. The
direction is local to the sketch plane. Removing an axis leaves the current geometry intact.

The editor offers a direction within five degrees of an axis, based on the resolved preview.
The suggestion and the on/off switch are draft state, not saved constraints. Accepting preserves
the length source and direction of travel, replacing the inferred angle with the exact axis
direction. Shift-click checks the offered axis at the clicked point rather than a stale hover.
Ordinary placement never infers a constraint, even for an exact cardinal angle.

Version 15 adds `equalSides` to rectangles and `relations` to line chains and mixed paths.
`equalSides` names the controlling extent (`width` or `height`). The other extent cannot have
its own driving dimension. Distance between opposite rectangle edges uses the existing extent
formula. A chain relation names two authored straight segments by `first` and `second` item ID,
not list position. Generated rounds and the inferred closing line cannot be selected. `kind` is
`equal`, `parallel`, `perpendicular`, `angle` (with an `angle` formula) or `distance` (with a
`distance` formula). The formula fields participate in normal parameter validation and renaming.

Read and rebuild resolve relations before rounding. A shared vertex uses the included angle
between the two rays out of the vertex, strictly between 0° and 180°. A positive distance is
measured perpendicular to parallel lines and solved over intervening straight segments.
There are at most 512 relations per sketch. Fixed directions and lengths take precedence;
otherwise the earliest segment in a linked group supplies its initial direction or length.
The editor previews a candidate against the whole sketch, keeping the old draft on refusal.
Removal uses the solved, unrounded geometry to seed newly free dimensions. It does not replace
independent driving formulas. Editing a sketch to add relations upgrades its version in the
same `step.change`; previews do not issue commands.

Version 16 adds `links` between sketches on the same unplaced base plane. Each entry names
the moving `item` and an earlier `target` item reference (step ID and item ID). Names and
indices are for display only. The current outline is a circle or a chain of lines and center
arcs. Position links translate that outline without changing the earlier sketch or moving its
construction lines. Generated closing lines and corner rounds are not link targets.

- `concentric` relates centers; `equalRadius` drives a radius independently of position.
- `tangent` between a line and round curve records which `side` of the directed line the
  center lies on. Two round curves use external tangency. Contact must fall on the actual
  segment and arc sweep, not just on the supporting line or circle.
- `touching` and `symmetric` identify `point` and `targetPoint` by `start`, `end` or
  `center`. Symmetry names the current sketch's construction line in `axis`. `midpoint`
  uses a moving point and a target straight segment.

The source formulas stay in the step. Removing a link restores them, including when the
earlier geometry can no longer be resolved. A failed solve must not select another target.

**Move** is a draft operation, not another sketch version. Keep it distinct from the next
line or curve pick. Re-evaluate each preview from the original outline in its local plane.
Only literal coordinates may change. Absolute Bézier controls and ends travel with the
outline; construction and projected guides do not. A pointer may follow the available
direction of motion. Exact offsets must be satisfied in both directions or refused. The
solver checks actual contact on finite segments and arc sweeps, not their extensions.
Recheck later linked sketches in history order as well. A move that breaks a previously
solvable link is refused and names the affected step. Unrelated failures are not a reason
to block a move.
Report a position lock separately from a fully defined outline. Undo move, cancellation,
and a lost pointer capture do not write history. Apply changes the draft, and Finish sketch
uses the same native step command as any other edit.

Trim and extend are edits to an open `line` or `path` sketch, not a new sketch version. The editor
intersects the support of the first or last segment (the whole line, or the whole circle of an arc)
with the other segments, the construction lines and the projected edges, and offers each crossing
as a stop: a trim when it lies within the segment, an extension when it lies ahead of the free end.
Applying a stop rewrites only that segment, as plain numbers: a line's `length`, or an arc's
`sweep`, plus its `start` when the chain's first arc is cut at its start. Trimming or extending the
start of a line also rewrites the sketch's `x` and `y`, so every later segment stays in place. All
IDs are kept, and the result is saved by the ordinary `step.change` when the sketch is finished, so
undo and replay need nothing new. A stop whose result `readSketch` refuses is not offered. Bézier
segments are neither trimmed, extended nor used as boundaries.

Offset is an editor operation too, with no sketch version and no new command. `offsetChain` moves
each line or arc of the outline sideways by a signed distance: a line stays parallel, an arc keeps
its centre and takes a new radius. Neighbours that no longer touch are joined where their supports
cross, nearest the original corner, so corners stay sharp. It refuses with a reason when a Bézier
curve is present, a segment would reverse or vanish, a corner has no crossing, or the result
touches or crosses itself by the profile contact rule, which here also covers open chains. The
editor writes the result as plain numbers: a circle stays a `circle`, a chain of lines stays a
`line`, and everything else, including a rectangle, slot, polygon or a rounded chain, becomes a
`path` with explicit arcs. Segment IDs are kept where they are valid path IDs and unique. The
preview is read back from that input by `readSketch`, so it is what would be built. **Add as a new
sketch** runs the ordinary `step.change` or `step.add` for the open sketch when it has unsaved
changes, then a `step.add` for the offset on the same plane, face and placement, without its
guides. **Replace this outline** only changes the open draft, and is offered when the step is new
or the offset has the same `shape`, because a saved step keeps its shape.

Mirror follows the same pattern. `mirrorCurve` reflects a line, arc, circle or Bézier curve across
a whole straight line: one of the sheet's axes, a construction line, a straight projected edge or a
straight segment of the outline. An arc's image has the reflected centre and the opposite sweep.
**Add as a new sketch** writes the image through the same writer and commands as an offset, keeping
the source's item IDs in the new step; a circle keeps its `diameter` formula. **Join to this
chain** applies to an open `line` or `path` with an end on the mirror. `joinMirror` reverses the
image so it runs on from that end, or up to the start when only the start is on the mirror, and
refuses when neither end is on it or when the combined chain fails the contact rule. The source
segments are left exactly as written, formulas included; the image is added as numbers. Its IDs
come from `mirrorNames`: `mirror_<source ID>`, or the next free `mirror_<n>` when that is taken,
too long or not a valid ID, so replay gives the same IDs. When both ends are on the mirror the
sketch gets a `close` ID and becomes a closed profile. A saved `line` step is not joined to an
image with arcs, because that would change its shape.

The built-in `extrude` version 1 takes a `profile` step reference to an earlier closed sketch and a
strictly positive length formula `distance`. It creates a new solid in the positive normal of the sketch
plane, leaving earlier bodies untouched. Its ID is `<step>/1`; the start and end faces and each profile
curve's side face keep their source names when the depth or profile dimensions change. A preview runs on
temporary geometry, not on history or the saved result. Releasing the depth handle or pressing Enter
issues one `step.add` or `step.change`.

Version 2 keeps those inputs and accepts an optional `target` body reference. Omit `target` to make a
new body. With `target`, the extruded solid removes material from that one body, in the same positive
plane direction. The result must be exactly one smaller solid. It keeps the target's ID and name;
surviving faces keep their names, and newly exposed walls come from the extrusion that cut them.
If nothing is removed, the whole body would disappear, or the body would split, the step fails and
the last good result stays visible. This first slice never assigns IDs by the order the kernel returns
pieces. Supporting split cuts later requires persistent piece identity before they can be referenced.

Version 3 adds the optional `reverse` flag for a Cut. With `reverse: true`, the tool travels opposite
the sketch normal; the `distance` formula is still positive. The editor writes the flag for a new
Cut when its explicitly selected target is the body supporting the sketch at the sketch’s place in
history. New body, base-plane cuts, and cuts of another body keep the forward direction. Rebuilding
or editing an existing operation uses its saved direction, including the forward direction of v1
and v2. It does not guess the side from which preview happens to remove material.

Version 4 accepts `end: "through"` instead of `distance` for a cut with an explicit `target`.
It keeps the same direction rule. Preview and rebuild project the target's exact pre-cut bounding
box onto the requested direction and run a prism from the sketch plane past the farthest possible
point. The projection bounds the tool; only the exact solid intersection is removed. The derived
distance isn't saved. A thicker target needs no edit to the cut, and the operation never changes
direction or targets another body to find material.

Version 5 also accepts `end: "face"` and `endFace`, instead of `distance`, for a new body
or a cut. `endFace` is an exact named face in the steps before the extrusion and is independent
of the cut's `target`. The face must be flat, parallel to the solved sketch plane, and ahead
in the signed extrusion direction. The whole face plane defines the end, not the bounded face
patch. Rebuild recomputes the extent; missing, ambiguous and unsuitable faces are refused
without reusing the old extent or reversing direction. Existing cut refusals still apply.
For a failed end-face reference, the existing face-repair workflow shows the geometry before the
Extrude. The worker checks a replacement against the same sketch plane and direction as replay
before changing the saved reference. An unsuitable pick leaves both the design and last good
result unchanged.
The editor asks the worker for a selectable drawing of the current geometry for a new Extrude,
or the saved geometry immediately before the edited Extrude when reopening. That drawing and the
temporary preview are separate from the published model. The worker resolves the named reference
and returns the computed depth and exact preview together. For Cut it uses the same target and
removed-material preview as a fixed-depth cut. The computed depth is never authored as a formula
or saved in the step, and a late response from another design state cannot be applied.

Version 6 adds `oppositeDistance` to a fixed-distance Extrude. When it is present, `distance`
is Side 1 along the solved sketch normal and `oppositeDistance` is Side 2 against it. Both
are required, independently evaluated length formulas; each must be finite and strictly
positive. Two-sided input cannot include `reverse`, `end`, or `endFace`. With neither a second
distance nor a change of end condition, the one-sided rules are unchanged.

Replay and preview use one prism of the closed profile over `[-oppositeDistance, distance]`,
measured from the solved sketch plane. New body makes one solid at `<step>/1`, with `start`
on Side 2 and `end` on Side 1; side faces still follow the profile curve names. Cut subtracts
the same prism once from the explicit `target` and applies the same no-material, empty, and
split refusals as one-sided Cut. A refused preview changes neither the step nor the published
geometry. A failed rebuild, including one caused by a parameter now evaluating to a nonpositive
length on either side, leaves the last good geometry visible.

The two formulas are saved on the same Extrude step, not as evaluated lengths or separate steps.
New steps use version 6; adding `oppositeDistance` to an older step requires an explicit upgrade
to version 6 in the same `step.change` as the complete replacement input. Ordinary edits and
opening/saving keep the saved version. Removing `oppositeDistance` in a version 6 edit returns
to one-sided behavior without downgrading the step.

In the editor, **Two sides** is a fixed-distance choice. Each handle changes only its own
field and cancellation restores that field's exact formula. Both fields are validated before
one commit; a bad side hides the temporary result. Reopening reads both formulas. Returning
to **One side** removes the second formula without changing the chosen cut target.

Cut previews render the intersection of the tool and the explicitly selected target, not the whole
tool. When editing an existing cut, preview uses the target immediately before that step so it does
not cut the already-cut result. The sketch, target and direction stay fixed while editing the depth; downstream
steps rebuild after commit. Preview refusals leave history and the published drawing unchanged.

**A step that is not available**, because its plugin is missing or its version is newer, keeps its data exactly as it was. The design opens to its last result, says what is missing, and can be viewed and downloaded. It cannot be changed until the step is available, because nothing after a change could be rebuilt.

**A step that fails** stays in the design with its reason. The steps that need it fail too, and the last good result stays in view. A design with a failed step can still be saved.

## Pointing at faces, edges and points

Everything in this table except an item of an imported model can be pointed at today.

An engine numbers faces and edges afresh on each rebuild, so its numbers are never saved. A reference says where the item came from:

| Item | Saved as |
| --- | --- |
| Origin plane or axis | Its name, such as `xy` or `z` |
| Something in a sketch | The step and the ID of the line, arc or point |
| Body | The body's ID |
| Face | `face`, the name of the face |
| Edge | `faces`, the names of the two faces it lies between |
| Corner | `faces`, the names of the 3 to 16 faces that meet there |
| Item of an imported model | The `import` step and a description of its shape and place |

A face's name is the step that made it, its part in that step and, where there are several, the item it came from: `s_52de/end`, or `s_52de/side/line_1` for the wall of one sketch line. A face keeps its name through every later step. It can have more than one name, when two steps made it together.

One face can become several when a later step cuts it, and two faces can share more than one edge. So when several items have the same origin, the reference also saves one thing that tells the picked one apart:

- `near`: the names of up to 16 faces that it touches and none of the others do.
- `place`, only when there is no such face: how many items there are, and how many of them come before this one along x, y and z.

```json
{ "kind": "face", "face": "s_52de/end", "near": ["s_52de/side/left", "s_8c1f/side/left"] }
```

To find an item again, collect every item with the saved origin. Then:

1. With `near`, use the only one that touches every saved face that is still in the model. At least one must be.
2. With `place`, use the one with the same count and the same place.
3. With neither, it was the only one when it was picked. Use it if it still is.
4. Otherwise the step fails with `missing` or `ambiguous`, and the person picks again.

Never use the nearest match. Being the only one left is not enough either: when a cut takes away the picked half of a face, the other half is the only one left.

Two limits follow from this:

- `place` is measured along the axes of the design. A step that turns a body must measure it along the body's own axes, so [#1220](https://github.com/prism3d-app/prism3d/issues/1220) settles that before it adds `move`.
- "The same item" means the one beside the same faces. If two cuts that bound a piece change places, the piece that is beside them afterwards may be a different one to a person's eye.

A person can also choose a rule, such as every edge of a face or every edge that joins smoothly. A rule is saved as the rule, so it follows the shape when it changes. The feature that needs the first one adds it.

The tests prove this with the real engine, for flat and round faces made by extruding, cutting and rounding: resizing, splitting, reordering and removing steps, and random edits of a plate with up to three slots. A step type that makes other shapes adds its own cases.

## Commands

A command takes a design and returns a new one, or a refusal. It never changes the design it was given, and it needs no engine.

| Command | What it does |
| --- | --- |
| `parameter.add`, `.change`, `.move`, `.remove` | Edit the named parameters. `.change` also renames |
| `step.add`, `.change`, `.move`, `.remove` | Edit the steps. `.change` also renames, and turns a step on or off |
| `body.rename` | Name a body |
| `design.units` | Change the units shown |
| `group` | Apply several commands together, or none of them. One undo reverses all of it. It holds at most 200, and no other group |

`.add` and `.move` take `before`, the ID of the item to go in front of. Without it, the item goes last. `.add` also accepts an `id`, so that later commands in the same group can use what it adds. An ID that is in use, or that a broken step still points at, is refused.

Each command carries the number of the design state it was made from. If the design has changed since, the command is refused as `changed`, and the sender looks again. The agent and the person [take turns](../adr/0033-browser-cad.md#working-with-an-agent), so this catches a command that arrives late, such as one sent just before Pause.

A refusal has a code, the field it concerns, and any steps involved. Screens choose their own words for it. In a group, `command` says which one was refused, counted from 0.

| Code | When |
| --- | --- |
| `changed` | The design has moved on |
| `invalid` | An unknown command or field, a wrong type, or a value out of range |
| `formula` | A formula cannot be read, has the wrong kind, or refers to itself |
| `not-found` | It names something the design does not have |
| `order` | A step would use something made by itself, a later step or a step that is turned off |
| `in-use` | Removing, moving or turning this off would break the listed steps or parameters, including steps that need a step that breaks |
| `unavailable` | The design has a step this version cannot run |
| `too-large` | The design or group would pass a limit |

`in-use` lets the screen show what would break before it happens. Sending the command again with `allowBroken` accepts that. The listed steps then fail visibly until they are repaired. A parameter in use can never be removed this way.

Refusing and failing are different. A command is refused when it makes no sense as written. A command that makes sense is accepted even if the shape turns out to be impossible, and its step then fails with a reason.

No command holds code, a file path or an address. A command that adds a file names bytes already checked and added to the session by their digest.

### Source bytes in history

At the [history boundary](../../apps/cad/web/src/design/history.ts), the caller can supply a
map of digest to bytes alongside a command. This is not part of command JSON or the state
published to the page. The final design of a group must reference each supplied digest in
an `attachment` field, including in nested lists and disabled steps. Each step's new source
dependencies must resolve from the current revision or the supplied map. A step can keep a
dependency on an already missing digest even when its list index changes. Unknown steps
still prevent editing.

Copy and verify the supplied bytes before accepting the edit. A mismatched or unused input
is `invalid`; a new dangling reference is `not-found`. Bound an incoming batch and the
distinct source bytes retained by the proposed history to the native file byte limit or a
lower caller budget. At most 1,000 source files belong to a revision. A refusal leaves both
history stacks alone. No preview or cancelled stroke calls this operation.

Each revision retains its own file set, sharing identical bytes. A new branch can reclaim
bytes owned only by discarded redo entries. A writer captures the matching design and a
private copy of its files, not every version from undo. Preserve files from the opened
package that no known field claimed. The archive layout is unchanged.

The build reads the files of its own revision and does not transfer undo buffers. The
worker sends immutable source snapshots alongside the design it publishes, only when the
file set changes. If the worker stops before a draft is written, the page can give a
replacement worker the latest design and its matching source snapshot. Recovery checks
the source digests again; an invalid snapshot does not fall back to the original files.
Undo and redo start over when the worker is replaced. A tab reload still starts from the
last complete draft, so a quota failure leaves the newest changes at risk until a later
save works.

### Adopted evaluations

An `evaluation` v1 step has two input fields. `recipe` names the original UTF-8
JSON bytes of a checked [CAD SDK recipe](https://github.com/prism3d-app/prism3d-cad/blob/05b1bb4fb9885505204ba4bbecf895148711ab5b/docs/evaluation.md#recipe),
up to 65,536 bytes. `sources` lists the file digests in operand order, up to 64
entries. Two operands may name the same file. The list lets the native history
keep the right attachments. The recipe remains the only source of truth for
operand identities, exact build pins, references, units, transforms, tolerances
and output names. Do not hash a reserialization, load code named in the file,
or use a cached drawing as a source.

A trusted host uses the exact recipe and matching source bytes from a checked
evaluation when preparing an explicit edit. History retains them atomically
under `files/<sha256>`. A preview or failed evaluation is not an edit. A future
executor must verify that the ordered operands match the recipe before using
them and use only the exact currently approved build. Pins are not grants.
Undo can restore a recipe and its files, not permission or approval. The native
envelope is checked when reading this version. When the step cannot be rebuilt,
the document stays view only; CAD does not try another provider or assume
other steps are safe to edit. The file and any saved drawing can still be read.
The controlled rebuild in this task does not activate an SDK runner or qualify
an engine.

### Compare one adopted mesh evaluation

The [comparison binding](../../apps/cad/web/src/operations/compare-design.ts)
uses the SDK's [one-recipe mesh comparison](https://github.com/prism3d-app/prism3d-cad/blob/e0f07b0/docs/comparison.md).
A trusted caller resolves one candidate, provides the original adopted receipt and source
bytes, and supplies verified reference matches for that build. The app only compares a step
that still names that recipe and its original sources. A different design revision, purpose,
profile or grant invalidates the report and any prepared edit.

A compatible comparison does not change the drawing, history or saved recipe. The caller can
explicitly accept it as one `step.change`; the exact candidate recipe and operands enter
history together. Undo restores the old recipe and source bytes, not a grant. An incompatible
result is reviewable but cannot be adopted. Fixtures exercise this contract without enabling an
engine or any new Settings or editor controls. This is not a design-wide migration, solid
comparison, or manufacturing validation.

The [new-design preferences card](../../apps/cad/web/src/elements/settings/settings.ts)
is a separately published CAD element. Its fixture supplies profile-scoped preferences and
compatible build metadata; that port cannot change an open design, resolve an execution grant
or authorize an engine. The shipping release does not mount this Settings contribution.

### Source recovery in Workspace and Workshop

The [shared browser scenario](../../e2e/cad-source-recovery.ts) runs the same
STEP assembly through both installed shells. It undoes and redoes a rectangle
over the imported body, cancels an extrusion preview, recovers the draft after
a page reload, and retries a save whose response was lost after Library had
committed it. It checks that exactly one child revision names the original
revision, that the first revision is unchanged, and that both carry the exact
STEP bytes. It reopens the child from Library, then opens a copy stripped of
result meshes and checks the two bodies and the saved 16 mm width.

Run from the repository root. Each command uses a disposable browser sandbox:

```sh
sh e2e/run-projects-standalone.sh --config owner.config.ts projects-cad.owner.browser.ts --grep 'source survives'
sh e2e/run.sh cad.spec.ts --grep 'source survives'
```

The browser report attaches `CAD native source recovery` with the shell,
browser version, source SHA-256, saved revision IDs and package digests. The
[session tests](../../apps/cad/web/src/open/__tests__/source-recovery.test.ts)
separately exercise a quota failure and replacement worker with editable
fixture sources. The [recipe fixture](../../apps/cad/web/src/open/__tests__/evaluation-reopen.test.ts)
exercises exact pins and a controlled rebuild. The installed-shell scenario uses
the built-in STEP importer, not a production SDK evaluator, and does not certify
the [qualified-build matrix](https://github.com/prism3d-app/prism3d-cad/issues/27).

### Undo

The session keeps earlier states of the design. Undo and redo move through one history for the person and the agent. A new command after an undo drops the states that were undone. Undo is a change like any other, so an agent's command made before it is refused as `changed`.

## The engine

Start OpenCascade in the owning worker with `startKernel` from
[`@prism3d/shared/cad/kernel`](../../shared/web/src/cad/kernel.ts).
`drawShape` converts a shape to an indexed mesh and triangle spans by
face. Calling it doesn't transfer ownership of the shape. Each app
controls its worker lifetime and memory limits. CAD owns its modeling
operations, face history and design state. Reading a saved `.cad` result
through `@prism3d/shared/cad` doesn't load the kernel.

Use [`withCadKernel`](../../shared/web/cad.config.ts) in the Vite config
of an app that ships the kernel. It emits one external WebAssembly asset
and the associated license and source notices. The Bun catalog pins one
version of `occt-wasm` for the worker and shared adapter.

The [session](#the-session) turns each step into calls to the engine. The engine knows shapes, not steps or formulas. It:

- extrudes an outline, joins, cuts or overlaps two bodies, and rounds edges. Each feature adds the calls its steps need
- names every face, and carries the names through every later call. A face without a name is a fault in the engine, never a result
- lists a body's faces, edges and corners, and which of them touch, so that a reference can be found
- gives a mesh to draw, with each triangle tied to its face
- measures a body's axis-aligned extent, volume and center; a face's area; the radius of a cylinder
  or circular edge; edge length; and the shortest distance between two finite faces, edges or corners.
  An angle is the smaller, unoriented angle between two planes or two straight lines. The read-only
  worker returns millimetres and their powers, or degrees for angles. It uses the actual solid geometry,
  not the display mesh
- gives the triangles of the exact solid at a chosen detail, and the solids as STEP text, for [a file](#exporting)
- releases a body it is told is no longer needed

A call returns new bodies and leaves the ones it was given as they were. It fails with `impossible`, and the items at fault if the engine can tell, or with `memory`. It checks its input and result first: an open outline, a length of 0 or a shape that is not a sound solid is a failure, not a body.

Its own handles and numbers never leave the worker, and never enter the design, a command or a refusal. The tests save the same design through the real engine and through a stand-in that gives every body, face, edge and corner another number in another order. Both files are the same.

## The session

The session holds one open design. It applies commands, keeps the undo history, and builds the newest state. It publishes a snapshot when something changes: the design and its number, the last good result, the steps that failed, and whether it is building or was stopped.

It keeps what each step left. The next design is built from the first step that differs, by its place in the list, its type, or its input once the formulas are worked out. A new name, or a formula that comes to the same size, builds nothing.

A newer design replaces the one being built. The session looks for one between steps, about every 20 ms, and uses the steps already built that are the same in both. One engine call cannot be interrupted. A result for an older design is never shown.

When the design is again what the view shows, as after an undo, nothing is built.

The person can stop a rebuild. The session then keeps the view, takes changes and builds nothing until it is told to go on, or until the design is what the view shows again. It says which step it is at before it builds it. The editor shows that once a rebuild has taken a second. A stop, a change or an undo that comes during an engine call is dealt with when that call is done. The editor shows a stop at once.

A step fails with one of these. It leaves what was there before it, and later steps that do not need it still run.

| Reason | When |
| --- | --- |
| `source` | An earlier step it needs failed. It names that step |
| `missing`, `ambiguous` | What a field points at is gone, or could be several things. It names the field |
| `impossible` | The engine cannot make the shape. It lists the items at fault, when the engine can tell |

While any step fails, the last good result stays in view. The list marks every step that failed. The message names the first one, because later ones can fail because of it.

Finished sketch outlines come from that same successful build's profiles, including the resolved frame at the sketch's own step. The viewport draws their line geometry independently of solid picking. An enabled sketch can keep its last good outline after a failed edit; a disabled or deleted step, or a sketch with no last good outline, has none to toggle. Temporary face repair and modeling previews use their own drawings.

The eye in **Steps** changes only the open editor's view, keyed by sketch step ID. Rebuilds and undoing a modeling edit preserve the choice; opening a new editor session resets it. The choice is not a command, a saved field, or an input to profile eligibility.

When that step has a missing or ambiguous face reference, **Choose face** requests a temporary
drawing of the bodies immediately before the step. That is the geometry the step can reference;
the last good result can contain faces made later or removed by the current edits. The repair
preview is not a successful result and is never saved. Cancel discards it. At commit, the worker
checks the design state number and the failed input again, resolves the chosen flat face against
that same build stage, and replaces just that input leaf with a normal face reference. That is
one `step.change` in history, followed by the usual rebuild.

Running out of memory, or a fault in the engine or a step type, is not a failed step. The session stops building, says so and keeps the design. The next change, or a retry, starts a new engine.

A step that makes a body names it after itself: `s_52de/1`. A body keeps its ID through later steps. What the pieces are called when a step leaves one body in several is settled by [#1215](https://github.com/prism3d-app/prism3d/issues/1215), whose cuts are the first that can do it. The pieces must not trade IDs when the design changes.

### Budget

The [reference part](../../e2e/apps/cad/detailed.ts) is a plate with rounded corners and 48 holes, each with a rounded rim: 51 steps and about 46,000 triangles. [A test](../../e2e/apps/cad/budget.browser.ts) builds it with the real engine in every supported browser and fails above these limits. It takes the quickest of three, because a busy computer says nothing about CAD.

| What | Limit | Measured on an Apple M5 Pro |
| --- | --- | --- |
| Rebuild after a change to the first step | 5 s | 0.6 to 1.1 s |
| Rebuild after a change to the last step | 1 s | 0.14 to 0.25 s |
| Engine memory | 256 MB | 128 MB, which it starts with |
| Longest time the page does not answer, during a calculation of 500 ms | 250 ms | |

The time limits leave room for a computer several times slower. A feature that needs more must make its step quicker, not raise the limit.

- Beyond the [size of the file](#the-file) and the number of steps, no design is refused for being large. It gets slower: the same plate with 192 holes took 10 s for every step, and 1.1 s for the last one.
- Nearly all of that time goes to cutting the holes one by one, because each cut goes through the whole body again. A step that makes many alike, such as `pattern`, must cut them in one call.

## Order of work

1. The design, formulas, commands and undo, with the package reader and writer. No engine.
2. The engine interface and the real engine for a rectangle, a circle, extruding, combining and rounding, with references proved on it.
3. The session that rebuilds a design's steps.
4. The [CAD app](https://github.com/prism3d-app/prism3d/issues/34) opens a design. Each later feature adds its step types.

## Tests

- Saving and opening gives the same design. Saving the same design twice gives the same `design.json`.
- The same command from the screen and from the agent gives the same design.
- A refused command, and a group with one bad command, leave the design as it was.
- Damaged, oversized and hostile packages are refused, each with its reason.
- A design with an unknown step opens to its last result and keeps the step's data unchanged.
- The same commands and picks with the stand-in engine and the real one give the same `design.json`.
- Building after a change gives the same as building from nothing.
- After a resize, a split, a reorder or a removal, each reference finds the same item or fails. A test fails if it ever finds another.
- Random sequences of valid commands never make a design that cannot be opened, and undoing them all returns the first one.
