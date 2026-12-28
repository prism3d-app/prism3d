# Slicer engine

[`slicer-engine`](../../apps/slicer/engine/src/lib.rs) is the Rust library for Prism3D's
browser slicer. Its first step turns one placed mesh into layer outlines. There is no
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

These tests compare section geometry with known model dimensions. They do not
compare printer files or establish printer support; server slicer comparisons belong
to [#1175](https://github.com/prism3d-app/prism3d/issues/1175).
