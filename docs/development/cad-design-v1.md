# CAD design format and commands v1

How a CAD design is saved, how it changes, and what the engine must provide, for [#1208](https://github.com/prism3d-app/prism3d/issues/1208). [ADR 0033](../adr/0033-browser-cad.md) holds the decisions behind it.

Built so far, in `apps/cad/web/src/`: the design, formulas, commands and undo in `design/`, and the `.cad` file in `package/`. The engine and the app are not.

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

Treat every file as untrusted. Check the package, each path, each digest and the whole of `design.json` before using any of it. Refuse a file that is damaged, too large, or expands past the limit, and say why. Never run or fetch anything a design names.

| Limit | Size |
| --- | --- |
| The file, and everything in it once expanded | 512 MiB |
| `design.json` | 32 MiB |
| `result.json` | 4 MiB |
| Files in the package | 11,002: the two above, 10,000 meshes and 1,000 others |

A package holds nothing else. Any other path, a path listed twice, a wrong checksum or a file that does not match the digest it is named after makes it damaged. A package that breaks a limit cannot be saved either.

A result that cannot be read is left out and the design still opens, because the result can be built again and the design may be the only copy.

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
    { "id": "s_19bc", "type": "sketch", "version": 1, "name": "Base", "enabled": true, "madeBy": "person", "input": {} },
    { "id": "s_52de", "type": "extrude", "version": 1, "name": "Body", "enabled": true, "madeBy": "agent", "input": {} }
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

## Steps

Steps run in order. A step may use only what earlier steps made. Turning a step off skips it, so a later step cannot use what it made.

`type` and `version` say how to read `input`. A built-in type is one word. A plugin's type is `<plugin>/<type>`. The feature that adds a type writes down its inputs here before building it, and gives it a new `version` when their meaning changes.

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

Cutting and joining are not types. A step that makes a solid says what to do with it: start a new body, join, cut, or keep the overlap.

**A step that is not available**, because its plugin is missing or its version is newer, keeps its data exactly as it was. The design opens to its last result, says what is missing, and can be viewed, exported from that result and downloaded. It cannot be changed until the step is available, because nothing after a change could be rebuilt.

**A step that fails** stays in the design with its reason. The steps that need it fail too, and the last good result stays in view. A design with a failed step can still be saved.

## Pointing at faces, edges and points

Origins, sketch items, bodies and whole steps can be pointed at today. Faces, edges, corners and items of an imported model wait for the proof below.

An engine numbers faces and edges afresh on each rebuild, so its numbers are never saved. A reference says where the item came from:

| Item | Saved as |
| --- | --- |
| Origin plane or axis | Its name, such as `xy` or `z` |
| Something in a sketch | The step and the ID of the line, arc or point |
| Body | The body's ID |
| Face | The step that made it, and its part in that step, such as `start`, `end`, or `side` of one sketch line |
| Edge | The faces it lies between |
| Corner | The faces that meet there |
| Item of an imported model | The `import` step and a description of its shape and place |

One face can become several when a later step cuts it, and two faces can share more than one edge. So a reference also holds a description from when it was picked: the kind of surface or curve, its direction, and its place relative to the other candidates.

To find an item again:

1. Collect every item with the saved origin.
2. If there is one, use it.
3. If there are several, use the description only when it fits exactly one.
4. Otherwise the step fails with `missing` or `ambiguous`, and the person picks again.

Never use the nearest match. A person can also choose a rule, such as every edge of a face or every edge that joins smoothly. A rule is saved as the rule, so it follows the shape when it changes.

**Prove this before the format is final.** The engine trial traced no faces to the steps that made them. It found an edge again by its place and shape in 18 of 18 resized parts, which says nothing about a face that is split or a step that is moved. The first build tests resizing, splitting, reordering and removing a source item. If an engine cannot supply the origin, change this section rather than let a reference guess.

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

Each command carries the number of the design state it was made from. If the design has changed since, the command is refused as `changed`, and the sender looks again. This is how the agent sees a person's edit before its next step.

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

### Undo

The session keeps earlier states of the design. Undo and redo move through one history for the person and the agent. A new command after an undo drops the states that were undone. Undo is a change like any other, so an agent's command made before it is refused as `changed`.

## The engine

The session owns the design, applies commands and tells the engine what to rebuild. The engine:

- runs one step at a time, given its checked inputs and the results it depends on, and returns the new bodies or a failure with a reason and the items at fault
- reports, for each face, the step and part it came from, through every later step
- gives a mesh to draw, with each triangle tied to its face
- measures, and exports a body
- releases a result it is told is no longer needed

Its own handles and numbers never leave the worker, and never enter the design, a command or a refusal. The session keeps each step's result and rebuilds from the first step that changed. A result for an older state is discarded.

A stand-in engine with simple exact shapes implements the same interface. It is used to test the design, commands and session without the real engine.

## Order of work

1. The design, formulas, commands and undo, with the package reader and writer. No engine.
2. The engine interface with its stand-in, then the real engine for a rectangular and a round sketch, `extrude` and `round`. This is where references are proved.
3. The [CAD app](https://github.com/prism3d-app/prism3d/issues/34) opens a design. Each later feature adds its step types.

## Tests

- Saving and opening gives the same design. Saving the same design twice gives the same `design.json`.
- The same command from the screen and from the agent gives the same design.
- A refused command, and a group with one bad command, leave the design as it was.
- Damaged, oversized and hostile packages are refused, each with its reason.
- A design with an unknown step opens to its last result and keeps the step's data unchanged.
- The same commands with the stand-in engine and the real one give the same `design.json`.
- After a resize, a split, a reorder or a removal, each reference finds the same item or fails. A test fails if it ever finds another.
- Random sequences of valid commands never make a design that cannot be opened, and undoing them all returns the first one.
