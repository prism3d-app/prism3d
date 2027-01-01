import { expect, test } from "bun:test";
import { bodyId, type Geometry, type Transform, type Vector, type ViewBody } from "@prism3d/shared/viewport";
import { IDENTITY, place } from "../../../../../../shared/web/src/viewport/geometry";
import { placedMeshBounds } from "../../open/placed-mesh-bounds";
import { composePlacement } from "../affine";
import { orientPlacement } from "../auto-orient";
import { estimateTurn, supportExposure } from "../auto-turn";
import { rotation } from "../transform-selection";
import { MAX_TURN_FACETS, turnSurface } from "../turn-surface";

const points = new Float32Array([0, 0, 0, 60, 0, 0, 60, 60, 0, 0, 60, 0, 0, 0, 10, 60, 0, 55, 60, 60, 55, 0, 60, 10]);
const triangles = new Uint32Array([
  0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7,
]);
const ramp = { points, triangles };
const upended: Transform = [
  [-1, 0, 0],
  [0, -1, 0],
  [0, 0, -1],
  [150, 110, 55],
];
const upright: Transform = [IDENTITY[0], IDENTITY[1], IDENTITY[2], [90, 50, 0]];

function body(transform: Transform, mesh: Geometry = ramp): ViewBody {
  return { id: bodyId("part"), geometry: mesh, transform };
}

function orient(transform: Transform, mesh: Geometry = ramp) {
  const bounds = placedMeshBounds(mesh, transform);
  if (!bounds) throw new Error("Missing bounds");
  return orientPlacement([body(transform, mesh)], bounds);
}

function exposure(transform: Transform, mesh: Geometry = ramp) {
  const surface = turnSurface([body(transform, mesh)]);
  if (!surface) throw new Error("Unverified surface");
  return supportExposure(surface, [0, 0, 1]);
}

function dentedOctahedron(scale: number, dent: number): Geometry {
  const vertex = (x: number, y: number, z: number): Vector => [x * scale, y * scale, z * scale];
  const corners = [
    vertex(1, 0, 0),
    vertex(-1, 0, 0),
    vertex(0, 1, 0),
    vertex(0, -1, 0),
    vertex(0, 0, 1),
    vertex(0, 0, -1),
  ];
  const faces: readonly (readonly [number, number, number])[] = [
    [4, 0, 2],
    [4, 2, 1],
    [4, 1, 3],
    [4, 3, 0],
    [5, 2, 0],
    [5, 1, 2],
    [5, 3, 1],
    [5, 0, 3],
  ];
  const coordinates: number[] = [];
  const indices: number[] = [];
  const add = (a: Vector, b: Vector, c: Vector) => {
    const start = coordinates.length / 3;
    coordinates.push(...a, ...b, ...c);
    indices.push(start, start + 1, start + 2);
  };
  for (const [first, second, third] of faces) {
    const a = corners[first];
    const b = corners[second];
    const c = corners[third];
    if (!a || !b || !c) throw new Error("Missing octahedron corner");
    const centroid: Vector = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
    const inward: Vector = [centroid[0] * (1 - dent), centroid[1] * (1 - dent), centroid[2] * (1 - dent)];
    add(a, b, inward);
    add(b, c, inward);
    add(c, a, inward);
  }
  return { points: Float32Array.from(coordinates), triangles: Uint32Array.from(indices) };
}

function bake(mesh: Geometry, transform: Transform): Geometry {
  const baked = new Float32Array(mesh.points.length);
  for (let index = 0; index < mesh.points.length; index += 3) {
    const x = mesh.points[index];
    const y = mesh.points[index + 1];
    const z = mesh.points[index + 2];
    if (x === undefined || y === undefined || z === undefined) throw new Error("Missing vertex");
    baked.set(place([x, y, z], transform), index);
  }
  return mesh.triangles ? { points: baked, triangles: mesh.triangles } : { points: baked };
}

test("a side-lying part is seated at its current XY center with less support exposure", () => {
  const correction = orient(upended);
  if (!correction) throw new Error("Expected a correction");
  expect(orient(upended)).toEqual(correction);
  const corrected = composePlacement(correction, upended);
  const bounds = placedMeshBounds(ramp, corrected);
  if (!bounds) throw new Error("Missing oriented bounds");
  expect(bounds[0][2]).toBeCloseTo(0, 6);
  expect(bounds[0][0] + bounds[1][0]).toBeCloseTo(240, 6);
  expect(bounds[0][1] + bounds[1][1]).toBeCloseTo(160, 6);
  expect(exposure(corrected)).toBeLessThan(exposure(upended) * 0.95);
  expect(orient(corrected)).toBeNull();
});

test("an already settled part, including one only yawed about Z, stays where it is", () => {
  const yawed = composePlacement(rotation([0, 0, 20]), upright);
  expect(exposure(yawed)).toBeCloseTo(exposure(upright), 8);
  expect(orient(upright)).toBeNull();
  expect(orient(yawed)).toBeNull();
});

test("a pure yaw of an exposed part does not reduce exposure and is not chosen on its own", () => {
  const yawed = composePlacement(rotation([0, 0, 35]), upended);
  expect(exposure(yawed)).toBeCloseTo(exposure(upended), 6);
  const correction = orient(yawed);
  if (!correction) throw new Error("Expected a correction that is not yaw alone");
  const corrected = composePlacement(correction, yawed);
  expect(exposure(corrected)).toBeLessThan(exposure(yawed) * 0.95);
});

test("Auto Orient refuses the same unverified geometry as Reduce supports", () => {
  expect(orient(upright, { points, triangles: triangles.slice(0, 3) })).toBeUndefined();
  expect(
    orientPlacement(
      [body(upright, { points, triangles: new Uint32Array(3 * (MAX_TURN_FACETS + 1)) })],
      [
        [0, 0, 0],
        [1, 1, 1],
      ],
    ),
  ).toBeUndefined();
});

function brick(): Geometry {
  const corners = [0, 0, 0, 60, 0, 0, 60, 40, 0, 0, 40, 0, 0, 0, 20, 60, 0, 20, 60, 40, 20, 0, 40, 20];
  const faces = [
    0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7,
  ];
  return { points: Float32Array.from(corners), triangles: Uint32Array.from(faces) };
}

function contacts(mesh: Geometry, transform: Transform) {
  let onPlate = 0;
  for (let index = 0; index < mesh.points.length; index += 3) {
    const x = mesh.points[index];
    const y = mesh.points[index + 1];
    const z = mesh.points[index + 2];
    if (x === undefined || y === undefined || z === undefined) throw new Error("Missing vertex");
    const height = place([x, y, z], transform)[2];
    expect(height).toBeGreaterThanOrEqual(-1e-4);
    if (height <= 1e-3) onPlate += 1;
  }
  return onPlate;
}

function boat(): Geometry {
  const corners = [0, 0, 0, 70, 0, 0, 70, 40, 0, 0, 40, 0, -12, 4, 18, 70, 4, 18, 70, 36, 18, -12, 36, 18];
  const faces = [
    0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7,
  ];
  return { points: Float32Array.from(corners), triangles: Uint32Array.from(faces) };
}

test("a broad hull with a bow overhang keeps the upright pose", () => {
  const mesh = boat();
  expect(orient(IDENTITY, mesh)).toBeNull();
  const tipped = rotation([0, 30, 0]);
  const correction = orient(tipped, mesh);
  if (!correction) throw new Error("Expected the hull to return upright");
  const placed = composePlacement(correction, tipped);
  for (const index of [0, 3, 6, 9]) {
    const point = place([mesh.points[index] ?? 0, mesh.points[index + 1] ?? 0, mesh.points[index + 2] ?? 0], placed);
    expect(point[2]).toBeCloseTo(0, 2);
  }
});

test("a box tilted about X rests on a face and its exposure falls", () => {
  const mesh = brick();
  for (const degrees of [40, 60]) {
    const pose = rotation([degrees, 0, 0]);
    const before = exposure(pose, mesh);
    const correction = orient(pose, mesh);
    if (!correction) throw new Error(`Expected ${degrees}° to orient from exposure ${before}`);
    const corrected = composePlacement(correction, pose);
    expect(exposure(corrected, mesh)).toBeLessThan(before);
    expect(contacts(mesh, corrected)).toBeGreaterThanOrEqual(3);
  }
});

test("a tilt between the axis and face bins can beat those bins", () => {
  const mesh = bake(dentedOctahedron(30, 0.55), rotation([8, 0, 0]));
  const bounds = placedMeshBounds(mesh, IDENTITY);
  if (!bounds) throw new Error("Missing dented bounds");
  const bodies = [body(IDENTITY, mesh)];
  const current = exposure(IDENTITY, mesh);
  const oriented = orientPlacement(bodies, bounds);
  if (!oriented) throw new Error(`Expected a tilt, exposure ${current}`);
  const after = exposure(oriented, mesh);
  expect(after).toBeLessThan(current * 0.95);
  // The old bins are exactly what Reduce supports would apply, when it would apply anything.
  const turned = estimateTurn(bodies, bounds);
  const bin = turned ? exposure(composePlacement(turned.correction, IDENTITY), mesh) : current;
  expect(after).toBeLessThan(bin - 0.000001);
  const trace = (rotation: Transform) => rotation[0][0] + rotation[1][1] + rotation[2][2];
  const angle = (rotation: Transform) => Math.acos(Math.min(1, Math.max(-1, (trace(rotation) - 1) / 2)));
  // Z is fixed by the up direction, so the chosen twist is the smaller turn.
  expect(angle(oriented)).toBeLessThan(angle(composePlacement(rotation([0, 0, 90]), oriented)));
});
