# Slicer engine

[`slicer-engine`](../../apps/slicer/engine/src/lib.rs) is the Rust library for Prism3D's
browser slicer. It turns one placed mesh into layer outlines, then plans wall paths. There is no
file reader, worker, server job or printer output in the library. See
[ADR 0034](../adr/0034-slicing.md) and [#1167](https://github.com/prism3d-app/prism3d/issues/1167).

## Mesh to sections

`sections` borrows a slice of triangles. Use micrometres, with the bed at Z = 0 and vertices
counterclockwise as seen from outside each solid. Give `LayerHeights` the first layer thickness
and the thickness of each subsequent layer. Both must be positive. The result is a list of
`Section`s from the bed up, including empty layers between solids. Each gives the layer's
bottom and top, islands of material with any holes, and the endpoints of any gaps closed.

- Sample halfway between bottom and top. For a 0.3 mm first layer and 0.2 mm thereafter,
  sample at 0.15, 0.4, 0.6 mm and so on. A face spans a plane when its lowest vertex
  is at or below the plane and its highest is above it. A flat cap on a sampling plane
  thus rounds the height down by half a layer. Horizontal faces contribute no segments.
- Compute intersections with integer arithmetic, keeping half-micron Z values exact.
  Round XY to the nearest micron, ties towards positive infinity. Discard point contacts.
- Match directed endpoints exactly first. If two edges both enter or both leave
  a point, follow the ring without relying on direction. Report the first conflict
  on that ring. Keep the majority winding so reversed faces do not change a nested
  solid into a hole. On a tie, count enclosing rings: odd depth means a hole.
  Stop with a location if that walk reaches a branch or open end.
- In XY order, join each remaining end to the
  nearest unmatched start within 49 µm (Euclidean distance), breaking ties in XY order.
  Report each join on its layer. An unmatched end fails with its position and one-based
  layer number. No vertex of the input changes. This is not mesh repair: an opening
  between sampling planes, such as a missing flat cap, need not break a section.
- Combine loops by nonzero winding. Overlapping or nested outward-wound solid shells
  add material; a through-hole winds the other way. Entirely inverted shells cannot
  be distinguished from intentional cavities by this step. Output outer rings run
  counterclockwise and holes clockwise. Rings begin
  at the least XY point without repeating it at the end. Holes and islands are sorted
  by their vertices, not input face order.

## Sections to walls

Pass the sections, `WallSettings` and a checkpoint to `walls`. The returned `WallPlan`
has one `WallLayer` for each input layer and a list of changes to details across layers.
Each extrusion is one continuous open stroke or closed circuit with an outer or inner
wall role. `Extrusion::segments()` gives the start, end and bead width of each move in
order. `widths` includes the closing move of a circuit; the points do not repeat its
start. The step does not choose a seam, travel move, material, speed or printer.
`interior` is the remaining area for solid and sparse fill, not the original cross section.

- Set nozzle diameter (0.1–2 mm), nominal width (at most 4 mm) and wall count (1–32).
  `WallSettings::try_new` sets the minimum feature size to 25% of the nozzle diameter
  and minimum line width to 85%, rounding up to the grid. `with_thresholds` replaces both
  values. Require 0 < minimum feature ≤ minimum line ≤ nominal width.
- Offset into material from every outside and hole, first by half a line, then by whole
  widths until the requested count or the end of the available area. A hole's wall centre
  is **outside** the opening. Compare spans including half a bead on each side against
  the section, within 0.05 mm, excluding deliberately altered details.
- To find narrow material, shrink and re-expand the region by a line width minus one
  grid step. Ignore slivers up to four micrometres thick along the restored boundary
  to avoid reporting rounding noise on curves. Never discard a separate island this way.
  A clipped corner under 45° on a thick part is not a separate detail.
- A band narrower than two nominal lines gets two narrower lines if both meet
  the minimum line width. For example, a 0.8 mm wall with 0.42 mm nominal and
  0.34 mm minimum widths gets two 0.4 mm lines. A thinner band gets one line.
  For uniform ribbons, find the last nonempty inset on a doubled grid and check
  that expanding it restores the area and holes. Simple straight and bent ribs can
  follow that ribbon. A narrow annulus follows the opening, offset outwards by
  half a line plus two micrometres for rounding.
- For networks and changing widths, build a local segment Voronoi diagram.
  Use original boundary segments, including holes, not points sampled along them.
  A contour shortcut must follow the original run to within 5 µm, keep sharp
  bends and winding and stay clear of nonincident edges and other rings.
  A bounding-box tree finds sites within reach of the largest narrow-wall disc.
  For each pair, keep the part of the bisector where neither a segment nor
  an endpoint is closer. Test line/line, line/reflex vertex and vertex/vertex
  pairs; adjacent edges alone describe a corner, not an extrusion into its tip.
- Approximate the resulting curves by chords with up to 5 µm centre deviation
  and 10 µm width interpolation error. Clip **after** finding the diagram,
  against material already covered by regular loops. Otherwise cutting a rib
  off its body invents a taper to zero and a false warning. Snap centres to the
  micron grid and coalesce nodes within 4 µm to keep a nearly tied junction
  together. Trace from ends and junctions, then trace closed circuits. Split
  a taper at width thresholds and give each move its mean bead width. Keep
  branches continuous through bends and width changes; a gap or a change of
  line count starts new paths.
- A broad junction can have its own perimeter loops. Derive them from the
  shrunken core to avoid amplifying rounding at the bevels. A remaining
  island must fit a minimum line to pass to fill. If a narrow isolated feature
  has no usable branch, try a minimum bead on the longest safe inset edge
  and report `Incomplete` even if that partial stroke fits.
- With a 0.4 mm nozzle a 0.09 mm rib is skipped with a warning, a 0.15 mm rib gets a
  0.34 mm line with a note, and a 0.34 mm rib keeps its width. Before widening, check
  the footprint against holes, other islands and earlier strokes. Keep original-width
  strokes first, then consider widened strokes in XY order. Restore branch order
  and join accepted widenings to their neighbours. Skip an unsafe widening with
  a distinct warning. If no wall survives, fail rather than return an empty plan.
- A change names its first position and inclusive one-based layer range. Match it once
  to the nearest location with the same change on the preceding layer, within one minimum
  feature size. Ties break by XY. A break in the run starts a new group.

The [wall material checks](../../apps/slicer/engine/tests/walls/coverage.rs) compare
line length times width plus remaining interior and any independently known, reported
omissions with the polygon area. Allow 10% for open ends and overlap at junctions.
This estimates material, not spatial coverage; the tests also check arm tips, junctions,
hole sizes, and local widths. A network whose lines account for less than 90% without
an identified omission gets an `Incomplete` warning. Deliberate widening has its own
width and location tests instead of an area target.

The [independent geometry checks](../../apps/slicer/engine/src/walls/narrow/axis/tests.rs)
compare chord endpoints and midpoints to the two nearest distinct contacts on
**all** source edges. A 5 µm centre error can change their distance difference
by 10 µm. Check connectivity and sweep coverage on a 100 µm lattice, allowing
the half-diagonal of a sample cell. For each uncovered sample, search for an
inscribed disc of the wall's local bead width containing it. Such a disc can
grow into a maximal disc, so this tests the ideal without reusing the diagram.
Only excuse a sample if no such disc fits and it is within one bead width of
a convex source corner. The tests report raw and ideal misses separately.

## Progress and limits

The async checkpoint reports completed faces or layers and the total for that stage.
The caller can yield to its event loop there. Return `ControlFlow::Break(())` for
`SectionError::Cancelled`. No partial sections escape. A caller that never suspends
computes the entire result synchronously. The worker and its memory policy belong to
[#1174](https://github.com/prism3d-app/prism3d/issues/1174).

| Resource | Maximum |
| --- | ---: |
| Absolute XY, Z above bed, or layer height | 10,000 mm |
| Input triangles | 4,500,000 |
| Layers | 10,000 |
| Face-plane cuts, including point contacts | 32,000,000 |
| Active faces per plane | 65,536 |
| Gaps per layer | 128 |
| Rings with corrected winding per layer | 128 |
| Pairs with overlapping XY boxes per layer | 262,144 |
| Output rings | 300,000 |
| Vertices in all output rings | 12,000,000 |

Index each face only at its first sampling plane and expire it after its last.
Check for cancellation every 4,096 faces and before each layer. Only one layer
of cuts is held at once. A sweep counts overlapping boxes in O(n log n) before
polygon union. A large number of parallel edges with overlapping X ranges alone
doesn't exhaust the pair budget. Dense crossings and coincident edges can.

These are work and storage limits, not a guarantee of available browser memory.
At the limits the input mesh occupies 162 MB, face records 36 MB before spare
capacity, one plane of segments about 1 MB and output coordinates 96 MB, plus
ring, warning and temporary working storage.

Wall planning checks for cancellation before each layer and between islands or details
after 1,024 units of geometry work. It limits one polygon input
to 65,536 points and each temporary diagram to 262,144 chords. The 20 million
point and geometry comparison budget resets on each layer. `ComplexLayer`
identifies the layer that exhausted it. The entire plan retains at most
16 million points (up to 192 MB for XY and widths),
one million paths and interior rings, and 300,000 grouped detail changes. Consecutive
layers with exactly equal regions share the same wall and interior slices. Charge
their storage once, but check the input and cancellation, advance Z and extend
detail runs on every layer. A failure returns no partial plan.

## Checks

```sh
cargo test --locked -p slicer-engine
rustup target add wasm32-unknown-unknown
cargo build --locked -p slicer-engine --tests --target wasm32-unknown-unknown
```

The WebAssembly check links the same test executables but does not run a browser.
The [original fixture builders](../../apps/slicer/engine/tests/fixtures/mod.rs)
include a tube with a through-hole, tapered and straight blocks, and three workloads
at 0.1 mm layer height:

| Test filter | Model | Layers | Cuts |
| --- | --- | ---: | ---: |
| `textured_barrel` | Curved, ridged surface with 2,050,048 triangles | 1,000 | 2,048,000 |
| `dial_plate` | 100 separate toothed dials, 25,600 cuts per layer | 80 | 2,048,000 |
| `tall_column` | Fluted column, 200 mm high | 2,000 | 3,072,000 |

Run `cargo test --locked --release -p slicer-engine --test sections` with a filter above.
To measure memory without the compiler, run the test binary directly under the
platform's `time` utility. The same Rust suite runs under Wasmtime with
`cargo build --locked --release -p slicer-engine --tests --target wasm32-wasip1`
and `wasmtime run target/wasm32-wasip1/release/deps/sections-*.wasm textured_barrel`
in a clean build. WASI lets the test harness accept a filter and print results;
it's not the browser target.

### Wall planning at print sizes

The [organiser tests](../../apps/slicer/engine/tests/walls/sizes.rs) start with
sections, not meshes. Each repeats the same outline at 0.2 mm layer height with
a 0.4 mm nozzle, 0.42 mm nominal width and two requested walls. The size is cell
pitch times cell count; the last outside wall adds its thickness. The tests check
each grid span once, with no stop at a bend. A 0.8 mm divider gets a pair of
0.4 mm lines from neighbouring loops.

Release builds on macOS arm64 with Rust 1.99.1 and Wasmtime 52.0.1. Run each
filter separately as above under `/usr/bin/time -l`. Times are the Rust harness's
elapsed seconds, including fixture construction and assertions, excluding process
startup. Memory is peak process RSS in MiB, including the input and, for WASI,
the runtime. The WASI runs also capped linear memory at 128 MiB with
`-W max-memory-size=134217728 -W trap-on-grow-failure=y`.

| Filter | Cells | Wall (mm) | Layers | Paths/layer | Native s / MiB | WASI s / MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `organiser_200_single` | 4×4 | 0.6 | 250 | 36 | 0.02 / 3.8 | <0.01 / 17.7 |
| `small_grid_60` | 12×12 | 0.5 | 250 | 308 | 0.02 / 6.5 | 0.01 / 19.0 |
| `organiser_60` | 4×4 | 0.6 | 250 | 36 | 0.01 / 3.8 | <0.01 / 17.8 |
| `box_80` | 2×2 | 0.6 | 250 | 8 | <0.01 / 3.3 | <0.01 / 17.8 |
| `organiser_200_paired` | 4×4 | 0.8 | 250 | 17 | 0.01 / 3.6 | <0.01 / 17.8 |
| `tall_grid_200` | 40×40 | 0.5 | 500 | 3,276 | 0.17 / 62.5 | 0.13 / 67.0 |

The [rotation tests](../../apps/slicer/engine/tests/walls/varied.rs) start at
10° and 37°. At each angle, plan 250 identical sections, then another 250
turning by 0.1° each layer. Debug builds use only three layers for the turning
case. All walls are 0.6 mm. The tests compare path counts, detail reports and
material balance to the unrotated part, not to a time limit.

Run the release test binaries with `--exact walls::varied::large_honeycomb`
or another name below. Each row covers **all four stacks** plus the reference
layer. Measurements include process startup. The host had 18 cores and a
one-minute load average of 36–38. CPU seconds are user plus system time.

| Test | Paths/layer | Max area change | Native elapsed s / CPU s / MiB | WASI elapsed s / CPU s / MiB |
| --- | ---: | ---: | ---: | ---: |
| `large_organiser` (200 mm) | 36 | 0.058% | 1.17 / 0.81 / 6.2 | 0.88 / 0.80 / 18.2 |
| `small_organiser` (60 mm) | 36 | 0.048% | 1.15 / 0.83 / 6.5 | 0.90 / 0.82 / 18.2 |
| `rounded_organiser` (60 mm, 2 mm radius) | 78 | 0.043% | 6.27 / 4.38 / 16.8 | 5.06 / 4.61 / 19.7 |
| `large_rounded_organiser` (200 mm, 3 mm radius) | 78 | 0.055% | 4.29 / 4.12 / 19.6 | 6.94 / 4.82 / 28.6 |
| `small_honeycomb` (8×8) | 187 | 0.056% | 4.23 / 2.36 / 14.9 | 2.87 / 2.30 / 21.2 |
| `large_honeycomb` (20×20) | 1,183 | 0.026% | 21.73 / 13.11 / 63.8 | 20.15 / 14.35 / 60.8 |

These tests compare section geometry with known model dimensions. They do not
compare printer files or establish printer support; server slicer comparisons belong
to [#1175](https://github.com/prism3d-app/prism3d/issues/1175).
