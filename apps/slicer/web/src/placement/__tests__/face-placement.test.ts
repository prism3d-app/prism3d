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
  expect(face.marks.strokes[0]?.points.length).toBe(18);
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

test("the plane of a picked leaf must support the whole occurrence", () => {
  const { document, face } = open(
    [body("cap"), body("protrusion", solid, translated([14, 0, 12]))],
    [occurrence(0, 0, 2)],
  );
  face.choose(vertical, { x: 4, y: 4 });
  expect(face.message).toBe("unsupported");
  expect(face.confirm()).toBe(false);
  expect(document.history.undo).toBe(false);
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

test("a degenerate connected mesh and coincident occurrences cannot supply a face", () => {
  const broken = body("broken", { ...solid, triangles: new Uint32Array([1, 2, 3, 0, 0, 2]) }, upper);
  for (const bodies of [
    [body("first"), body("also")],
    [body("first"), broken],
  ]) {
    const { document, face } = open(bodies, [occurrence(0, 0, 1), occurrence(1, 1, 2)]);
    face.choose(vertical, { x: 4, y: 4 });
    expect(face.message).toBe("ambiguous");
    expect(document.history.undo).toBe(false);
  }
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

test("the clicked facet on a tessellated curved wall is not a flat support face", () => {
  const { document, face } = open([body("wall", wall())], [occurrence(0, 0, 1)]);
  const side: Sight = {
    under: (x, y) => [0, x, y],
    place: ([x, y, z]) => [y, z, x],
    toward: [1, 0, 0],
    scale: 1,
  };
  face.choose(side, { x: 0.2, y: 4 });
  expect(face.message).toBe("curved");
  expect(document.history.undo).toBe(false);
});

function denseSolid(extra: readonly number[]) {
  const triangles = new Uint32Array(100_001 * 3 + (solid.triangles?.length ?? 0));
  if (solid.triangles) triangles.set(solid.triangles);
  for (let at = solid.triangles?.length ?? 0; at < triangles.length; at += 3) triangles.set([4, 5, 6], at);
  return { points: new Float32Array([...solid.points, ...extra]), triangles };
}

test("a dense leaf defers hover topology but picks the true supporting face on demand", () => {
  const geometry = denseSolid([2, 2, -1, 3, 2, -1, 2, 3, -1]);
  const { document, face } = open([body("dense", geometry)], [occurrence(0, 0, 1)]);
  const pixel = { x: 4, y: 4 };
  face.aim(vertical, pixel);
  expect(face.marks.strokes).toHaveLength(0);
  face.choose(vertical, pixel);
  expect(face.chosen?.part.index).toBe(0);
  expect(face.marks.strokes[0]?.points.length).toBe(18);
  expect(face.confirm()).toBe(true);
  expect(document.history.undo).toBe(true);
});

test("a face whose plane exceeds the topology budget is refused without a document edit", () => {
  const geometry = denseSolid([20, 0, -8, 21, 0, -9, 20, 1, -9]);
  const { document, face } = open([body("dense", geometry)], [occurrence(0, 0, 1)]);
  face.choose(vertical, { x: 4, y: 4 });
  expect(face.message).toBe("dense");
  expect(face.confirm()).toBe(false);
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
