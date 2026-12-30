import { beforeEach, expect, test } from "bun:test";
import { readStl } from "@prism3d/shared/stl";
import { readThreeMf } from "@prism3d/shared/three-mf";
import { EMPTY_DESIGN, type Step } from "../../design/design";
import { freshStorage } from "../../drafts/__tests__/fresh";
import { cornersOf, measure } from "../../export/__tests__/fixtures";
import type { ExportFile } from "../../export/write";
import type { OpenDesign } from "../open-design";
import { body, newOpen, plate, profile, view } from "./cut-fixture";

beforeEach(freshStorage);

const post = "s_post/1";
const round: Step = {
  ...profile("s_ring", 0, 0, 0, 0),
  input: { shape: "circle", plane: "xy", x: "50 mm", y: "10 mm", diameter: "10 mm" },
};
const raised: Step = {
  ...plate,
  id: "s_post",
  name: "Post",
  input: { profile: { kind: "step", step: "s_ring" }, distance: "20 mm" },
};
const design = {
  ...EMPTY_DESIGN,
  steps: [profile("s_base", 0, 0, 30, 20), plate, round, raised],
  bodies: [
    { id: body, name: "Plate" },
    { id: post, name: "Post" },
  ],
};
const both = [
  { id: body, name: "Plate" },
  { id: post, name: "Post" },
];
const fine: ExportFile = { format: "3mf", unit: "mm", detail: "fine" };
const slow = { timeout: 15_000 };

async function opened() {
  const open = newOpen(design);
  await view(open, 1, [body, post]);
  return open;
}

/** What CAD's own engine says the body is. */
async function exact(open: OpenDesign, id: string) {
  const measured = await open.measure(1, [{ body: id, kind: "body", index: 0 }]);
  if (measured?.kind !== "body") throw new Error("The body could not be measured");
  return measured;
}

test(
  "a 3MF file has each chosen body by name, with the size and volume the engine measures",
  async () => {
    const open = await opened();
    try {
      const exported = await open.export({ seen: 1, bodies: both, file: fine, title: "Bracket" });
      expect(exported?.open).toEqual([]);
      const read = await readThreeMf(exported?.file ?? new Blob());
      if (read.status !== "ready") throw new Error(read.status);
      const parts = read.items.flatMap((item) => item.parts);
      expect(parts.map((part) => part.name)).toEqual(["Plate", "Post"]);
      expect([...read.documents.values()][0]?.metadata.get("Title")).toBe("Bracket");
      for (const [at, id] of [body, post].entries()) {
        const { sizeMm, volumeMm3 } = await exact(open, id);
        const { size, volume } = measure(cornersOf(parts[at]?.mesh ?? { points: [], triangles: [] }));
        // The widest point of a round wall can lie between two corners of its triangles.
        for (const axis of [0, 1, 2]) expect(Math.abs((size[axis] ?? 0) - (sizeMm[axis] ?? 0))).toBeLessThan(0.01);
        // A round wall drawn with flat triangles encloses a little less.
        expect(Math.abs(volume - volumeMm3) / volumeMm3).toBeLessThan(0.001);
      }
      expect((await exact(open, body)).volumeMm3).toBeCloseTo(6000, 6);
      expect((await exact(open, post)).volumeMm3).toBeCloseTo(500 * Math.PI, 6);
    } finally {
      open.close();
    }
  },
  slow,
);

test(
  "an STL file of one body in inches has that body alone, at its size in inches",
  async () => {
    const open = await opened();
    try {
      const file: ExportFile = { format: "stl", unit: "in", detail: "standard" };
      const exported = await open.export({ seen: 1, bodies: [{ id: body, name: "Plate" }], file, title: "Bracket" });
      const read = readStl(new Uint8Array((await exported?.file.arrayBuffer()) ?? new ArrayBuffer(0)), 100_000);
      if (read.status !== "ready") throw new Error(read.status);
      const { size, volume } = measure(read.points);
      expect(size.map((value) => Number((value * 25.4).toFixed(3)))).toEqual([30, 20, 10]);
      expect(volume * 25.4 ** 3).toBeCloseTo(6000, 1);
    } finally {
      open.close();
    }
  },
  slow,
);

/** The corners of the solids in STEP text, read without the engine: each `VERTEX_POINT` names its point. */
function cornersIn(text: string) {
  const entities = new Map(
    [...text.matchAll(/#(\d+) = CARTESIAN_POINT\('[^']*',\(([^)]*)\)\)/g)].map((found) => [found[1], found[2]]),
  );
  return [...text.matchAll(/VERTEX_POINT\('[^']*',#(\d+)\)/g)].map((found) =>
    (entities.get(found[1]) ?? "").split(",").map(Number),
  );
}

test(
  "a STEP file holds the exact solids in millimetres, and is refused for a view that has gone or a body that is not in it",
  async () => {
    const open = await opened();
    try {
      const step: ExportFile = { format: "step" };
      const exported = await open.export({ seen: 1, bodies: both, file: step, title: "Bracket" });
      expect((((await exported?.file.text()) ?? "").match(/MANIFOLD_SOLID_BREP\(/g) ?? []).length).toBe(2);
      const alone = await open.export({ seen: 1, bodies: [{ id: body, name: "Plate" }], file: step, title: "Bracket" });
      const corners = cornersIn((await alone?.file.text()) ?? "");
      expect(corners.length).toBe(8);
      const extent = [0, 1, 2].map((axis) => {
        const along = corners.map((corner) => corner[axis] ?? Number.NaN);
        return Math.max(...along) - Math.min(...along);
      });
      // A block's volume is the product of its sides.
      const { sizeMm, volumeMm3 } = await exact(open, body);
      expect(extent).toEqual([...sizeMm]);
      expect(extent.reduce((volume, side) => volume * side, 1)).toBeCloseTo(volumeMm3, 6);
      expect(extent).toEqual([30, 20, 10]);
      expect(await open.export({ seen: 2, bodies: both, file: step, title: "Bracket" })).toBeUndefined();
      const missing = [{ id: "s_gone/1", name: "Gone" }];
      expect(await open.export({ seen: 1, bodies: missing, file: step, title: "Bracket" })).toBeUndefined();
      expect(await open.export({ seen: 1, bodies: [], file: fine, title: "Bracket" })).toBeUndefined();
    } finally {
      open.close();
    }
  },
  slow,
);
