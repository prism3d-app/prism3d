import { expect, test } from "bun:test";
import {
  bodyId,
  type Geometry,
  type Sight,
  type Transform,
  type Vector,
  type ViewBody,
} from "@prism3d/shared/viewport";
import { IDENTITY, place } from "../../../../../../shared/web/src/viewport/geometry";
import { meshPicker } from "../../measure/part-picker";
import { EditorDocument } from "../../open/editor-document";
import { ModelPlacement, type PlacementScene } from "../../open/model-placement";
import type { PreviewOccurrence } from "../../open/preview-selection";
import { composePlacement } from "../affine";
import { FacePlacement } from "../face-placement";

const solid: Geometry = {
  points: new Float32Array([0, 0, 0, 12, 0, 0, 0, 12, 0, 0, 0, 12]),
  triangles: new Uint32Array([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]),
};
const mirror: Transform = [
  [-1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  [0, 0, 0],
];
const translated = (origin: Vector): Transform => [IDENTITY[0], IDENTITY[1], IDENTITY[2], origin];
const upper = translated([0, 0, 16]);
const vertical: Sight = {
  under: (x, y) => [x, y, 30],
  place: ([x, y, z]) => [x, y, z - 30],
  toward: [0, 0, 1],
  scale: 1,
};

function body(name: string, geometry = solid, transform?: Transform): ViewBody {
  return { id: bodyId(name), geometry, ...(transform && { transform }) };
}

function occurrence(index: number, start: number, end: number): PreviewOccurrence {
  return {
    name: `Part ${index + 1}`,
    part: { source: 0, plate: 1, index },
    bounds: [
      [-12, 0, 0],
      [12, 12, 28],
    ],
    start,
    end,
  };
}

function open(bodies: readonly ViewBody[], occurrences: readonly PreviewOccurrence[]) {
  const document = new EditorDocument(
    () => true,
    () => {},
  );
  document.open([
    { number: 1, name: null },
    { number: 2, name: null },
  ]);
  const scene: PlacementScene = {
    status: "ready",
    bed: [],
    area: [
      [-12, 0, 0],
      [12, 12, 28],
    ],
    bodies,
    occurrences,
  };
  const placement = new ModelPlacement(document);
  const plate = document.read("plate1");
  if (!plate) throw new Error("Missing plate");
  placement.observe(scene, plate.id, plate.membership);
  return { document, placement, scene, face: new FacePlacement(placement, plate.id, scene) };
}

test("the nearer occurrence is the only edit; a mirrored assembly keeps all leaves together", () => {
  const small: Transform = [
    [0.1, 0, 0],
    [0, 0.1, 0],
    [0, 0, 0.1],
    [-2, 2, 16],
  ];
  const { document, face } = open(
    [body("rear", solid, mirror), body("front", solid, composePlacement(upper, mirror)), body("inner", solid, small)],
    [occurrence(0, 0, 1), occurrence(1, 1, 3)],
  );
  const pixel = { x: -4, y: 4 };
  face.aim(vertical, pixel);
  expect(face.marks.strokes).toHaveLength(2);
  expect(face.marks.strokes[1]?.points.length).toBe(18);
  expect(face.marks.strokes[0]?.points.length).toBeGreaterThan(18);
  expect(document.history.undo).toBe(false);
  face.choose(vertical, pixel);
  expect(face.chosen?.part.index).toBe(1);
  expect(face.confirm()).toBe(true);
  expect(face.confirm()).toBe(false);
  const placements = document.read("plate1")?.membership.placements;
  expect(placements?.map(({ part }) => part.index)).toEqual([1]);
  const transform = placements?.[0]?.transform;
  if (!transform) throw new Error("Missing placement");
  const [x, y, z] = place([-4, 4, 20], transform);
  expect(x).toBeCloseTo(-4);
  expect(y).toBeCloseTo(4);
  expect(z).toBeCloseTo(0);
  expect(place(place([0, 0, 12], small), transform)[2]).toBeGreaterThan(0);
  expect(document.revisions.geometry("plate2")).toBe(0);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.history.undo).toBe(false);
  expect(document.command({ type: "redo" })).toBe(true);
  expect(document.read("plate1")?.membership.placements).toEqual(placements);
});

test("a triangle with geometry on both sides does not move the part", () => {
  const { document, face } = open(
    [body("cap"), body("protrusion", solid, translated([14, 0, 12]))],
    [occurrence(0, 0, 2)],
  );
  face.mode = "triangle";
  face.choose(vertical, { x: 4, y: 4 });
  expect(face.message).toBe("below");
  expect(face.confirm()).toBe(false);
  expect(document.history.undo).toBe(false);
  expect(document.read("plate1")?.membership.placements).toBeUndefined();
});

test("an occluding flat sheet is refused instead of picking the solid behind it", () => {
  const sheet = { points: new Float32Array([0, 0, 0, 12, 0, 0, 0, 12, 0]) };
  const { document, face } = open(
    [body("rear"), body("sheet", sheet, upper)],
    [occurrence(0, 0, 1), occurrence(1, 1, 2)],
  );
  face.choose(vertical, { x: 4, y: 4 });
  expect(face.message).toBe("unsupported");
  expect(face.confirm()).toBe(false);
  expect(document.history.undo).toBe(false);
});

test("coincident meshes at the same depth cannot supply a face", () => {
  const { document, face } = open([body("first"), body("also")], [occurrence(0, 0, 1), occurrence(1, 1, 2)]);
  face.choose(vertical, { x: 4, y: 4 });
  expect(face.message).toBe("ambiguous");
  expect(face.confirm()).toBe(false);
  expect(document.history.undo).toBe(false);
});

test("the same face cannot be confirmed after another placement, even if it was undone", () => {
  const part = occurrence(0, 0, 1);
  const { document, face } = open([body("part")], [part]);
  face.choose(vertical, { x: 4, y: 4 });
  expect(face.current).toBe(true);
  expect(
    document.editParts({
      type: "position-parts",
      from: "plate1",
      placements: [{ part: part.part, transform: upper }],
    }),
  ).toBe(true);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(face.current).toBe(false);
  expect(face.confirm()).toBe(false);
  expect(face.message).toBe("stale");
  face.choose(vertical, { x: 4, y: 4 });
  expect(face.message).toBe("stale");
  expect(document.history.undo).toBe(false);
});

test("a locked plate still accepts a manual face edit and preserves settings and other slice revisions", () => {
  const { document, face } = open([body("part")], [occurrence(0, 0, 1)]);
  const invalidated: string[] = [];
  document.invalidateServer = (plate) => invalidated.push(plate);
  expect(document.command({ type: "set-plate-lock", plate: "plate1", locked: true })).toBe(true);
  expect(
    document.command({
      type: "edit",
      plate: "plate1",
      edits: { materials: [0], layerHeights: [{ z: 3, height: 0.24 }] },
    }),
  ).toBe(true);
  const plan = document.read("plate1")?.plan;
  invalidated.length = 0;
  face.choose(vertical, { x: 4, y: 4 });
  expect(face.confirm()).toBe(true);
  expect(invalidated).toEqual(["plate1"]);
  expect(document.read("plate1")).toMatchObject({ locked: true, plan });
  expect(document.revisions.slice("plate2")).toBe(0);
});

function wall(): Geometry {
  const sections = 120;
  const vertex = (index: number, z: number): Vector => {
    const angle = (index * 2 * Math.PI) / sections;
    return [Math.cos(angle) * 12, Math.sin(angle) * 12, z];
  };
  return {
    points: new Float32Array(
      Array.from({ length: sections - 1 }, (_, i) => {
        const a = vertex(i, 0);
        const b = vertex(i + 1, 0);
        const c = vertex(i, 10);
        const d = vertex(i + 1, 10);
        return [...a, ...b, ...d, ...a, ...d, ...c];
      }).flat(),
    ),
  };
}

const side: Sight = {
  under: (x, y) => [0, x, y],
  place: ([x, y, z]) => [y, z, x],
  toward: [1, 0, 0],
  scale: 1,
};

function seatedHeights(document: EditorDocument) {
  const transform = document.read("plate1")?.membership.placements?.[0]?.transform;
  if (!transform) throw new Error("Missing placement");
  const geometry = wall();
  const heights: number[] = [];
  for (let index = 0; index < geometry.points.length; index += 3) {
    const point: Vector = [
      geometry.points[index] ?? 0,
      geometry.points[index + 1] ?? 0,
      geometry.points[index + 2] ?? 0,
    ];
    heights.push(place(point, transform)[2]);
  }
  return heights;
}

function rayPoint(sight: Sight, pixel: { x: number; y: number }, depth: number): Vector {
  const [x, y, z] = sight.under(pixel.x, pixel.y);
  const [dx, dy, dz] = sight.toward;
  return [x + depth * dx, y + depth * dy, z + depth * dz];
}

function pickedAnchor(geometry: Geometry, sight: Sight, pixel: { x: number; y: number }) {
  const hit = meshPicker([body("wall", geometry)])(sight, pixel);
  if (!hit) throw new Error("Expected the ray to hit the wall");
  return rayPoint(sight, pixel, hit.depth);
}

test("a hull face seats a curved part that has no large flat patch", () => {
  const geometry = wall();
  const { document, face } = open([body("wall", geometry)], [occurrence(0, 0, 1)]);
  const pixel = { x: 0.2, y: 4 };
  const anchor = pickedAnchor(geometry, side, pixel);
  face.choose(side, pixel);
  expect(face.message).toBeUndefined();
  expect(face.confirm()).toBe(true);
  expect(face.confirm()).toBe(false);
  const transform = document.read("plate1")?.membership.placements?.[0]?.transform;
  if (!transform) throw new Error("Missing placement");
  const seated = place(anchor, transform);
  expect(seated[0]).toBeCloseTo(anchor[0], 4);
  expect(seated[1]).toBeCloseTo(anchor[1], 4);
  expect(seated[2]).toBeCloseTo(0, 4);
  const heights = seatedHeights(document);
  expect(Math.min(...heights)).toBeGreaterThanOrEqual(-1e-4);
  expect(Math.min(...heights)).toBeCloseTo(0, 4);
  expect(document.history.undo).toBe(true);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.history.undo).toBe(false);
  expect(document.read("plate1")?.membership.placements).toBeUndefined();
});

test("one triangle seats when its neighbors are not coplanar", () => {
  const geometry = wall();
  const { document, face } = open([body("wall", geometry)], [occurrence(0, 0, 1)]);
  const pixel = { x: 0.2, y: 4 };
  const anchor = pickedAnchor(geometry, side, pixel);
  face.mode = "triangle";
  face.choose(side, pixel);
  expect(face.message).toBeUndefined();
  expect(face.confirm()).toBe(true);
  const transform = document.read("plate1")?.membership.placements?.[0]?.transform;
  if (!transform) throw new Error("Missing placement");
  const seated = place(anchor, transform);
  expect(seated[0]).toBeCloseTo(anchor[0], 4);
  expect(seated[1]).toBeCloseTo(anchor[1], 4);
  expect(seated[2]).toBeCloseTo(0, 4);
  expect(Math.min(...seatedHeights(document))).toBeGreaterThanOrEqual(-1e-4);
  expect(document.history.undo).toBe(true);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.history.undo).toBe(false);
});

function denseSolid(extra: readonly number[]) {
  const triangles = new Uint32Array(100_001 * 3 + (solid.triangles?.length ?? 0));
  if (solid.triangles) triangles.set(solid.triangles);
  for (let at = solid.triangles?.length ?? 0; at < triangles.length; at += 3) triangles.set([4, 5, 6], at);
  return { points: new Float32Array([...solid.points, ...extra]), triangles };
}

test("a dense leaf still seats on a hull face and records one undo", () => {
  const geometry = denseSolid([2, 2, -1, 3, 2, -1, 2, 3, -1]);
  const { document, face } = open([body("dense", geometry)], [occurrence(0, 0, 1)]);
  const pixel = { x: 4, y: 4 };
  face.aim(vertical, pixel);
  expect(face.marks.strokes).toHaveLength(2);
  face.choose(vertical, pixel);
  expect(face.chosen?.part.index).toBe(0);
  expect(face.confirm()).toBe(true);
  expect(document.history.undo).toBe(true);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.history.undo).toBe(false);
});

test("a miss clears aim and an already-seated face does not enter history", () => {
  const { document, face } = open([body("solid")], [occurrence(0, 0, 1)]);
  face.aim(vertical, { x: 4, y: 4 });
  face.aim(vertical, undefined);
  expect(face.marks.strokes).toHaveLength(0);
  face.choose(vertical, { x: 9, y: 9 });
  expect(face.message).toBe("miss");
  face.choose({ ...vertical, toward: [0, 0, -1] }, { x: 4, y: 4 });
  expect(face.message).toBe("unchanged");
  expect(document.history.undo).toBe(false);
});

test("a triangle with no area does not move the part or use the below-plate refusal", () => {
  const skinny = { points: new Float32Array([0, 0, 5, 10, 0, 5, 5, 1e-9, 5]) };
  const { document, face } = open([body("skinny", skinny)], [occurrence(0, 0, 1)]);
  face.mode = "triangle";
  face.choose(vertical, { x: 5, y: 1e-10 });
  expect(face.message).toBeUndefined();
  expect(face.chosen).toBeUndefined();
  expect(face.confirm()).toBe(false);
  expect(document.history.undo).toBe(false);
  expect(document.read("plate1")?.membership.placements).toBeUndefined();
});

test("switching mode drops an unconfirmed pick and the same mode keeps it", () => {
  const part = occurrence(0, 0, 1);
  const { document, face } = open([body("part")], [part]);
  expect(face.mode).toBe("hull");
  face.choose(vertical, { x: 4, y: 4 });
  expect(face.chosen?.part.index).toBe(0);
  face.mode = "hull";
  expect(face.chosen?.part.index).toBe(0);
  face.mode = "triangle";
  expect(face.mode).toBe("triangle");
  expect(face.chosen).toBeUndefined();
  expect(face.message).toBeUndefined();
  expect(face.confirm()).toBe(false);
  expect(document.history.undo).toBe(false);
  face.choose(vertical, { x: 4, y: 4 });
  expect(face.confirm()).toBe(true);
  expect(document.history.undo).toBe(true);
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.history.undo).toBe(false);
});

test("a part lock does not block laying the part on a face", () => {
  const part = occurrence(0, 0, 1);
  const { document, face } = open([body("part")], [part]);
  expect(document.setPartLock("plate1", [part.part], true)).toBe(true);
  face.choose(vertical, { x: 4, y: 4 });
  expect(face.confirm()).toBe(true);
  expect(document.read("plate1")?.lockedParts).toEqual([part.part]);
  expect(document.read("plate1")?.membership.placements).toHaveLength(1);
  expect(document.history.undo).toBe(true);
});
