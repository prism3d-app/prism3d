import { buildStep, type Site } from "../../../apps/cad/web/src/build/build-step";
import type { Curve } from "../../../apps/cad/web/src/engine/engine";

const LENGTH = { kind: "formula", of: "length" } as const;
/** The one body that `hole` and `rounding` change. */
const PLATE = "s_plate/1";
const plate = { kind: "body", body: PLATE } as const;

function rectangle(wide: number, deep: number): Curve[] {
  const corners = [
    [0, 0],
    [wide, 0],
    [wide, deep],
    [0, deep],
  ] as const;
  return corners.map((from, at) => ({
    item: `side_${at + 1}`,
    kind: "line",
    from,
    to: corners[(at + 1) % corners.length] ?? from,
  }));
}

function solid({ engine, step, bodies }: Site, wide: number, deep: number, tall: number) {
  const body = engine.extrude(step, { plane: "xy", offset: 0, curves: rectangle(wide, deep) }, tall);
  return { bodies: new Map(bodies).set(`${step}/1`, body) };
}

/** Stand-ins for the steps that the modeling features will add. */
export const steps = [
  buildStep({
    type: "block",
    version: 1,
    fields: { size: LENGTH },
    run: ({ size }, site) => solid(site, size, size, size),
  }),
  /** One calculation that cannot be interrupted, as some are in a detailed part. */
  buildStep({
    type: "slow",
    version: 1,
    fields: { size: LENGTH },
    run({ size }, site) {
      const until = performance.now() + 500;
      while (performance.now() < until);
      return solid(site, size, size, size);
    },
  }),
  buildStep({
    type: "plate",
    version: 1,
    fields: { wide: LENGTH, deep: LENGTH, thick: LENGTH },
    run: ({ wide, deep, thick }, site) => solid(site, wide, deep, thick),
  }),
  buildStep({
    type: "hole",
    version: 1,
    fields: { x: LENGTH, y: LENGTH, radius: LENGTH },
    run({ x, y, radius }, site) {
      const circle = { item: "circle_1", kind: "circle", centre: [x, y], radius } as const;
      const tool = site.engine.extrude(site.step, { plane: "xy", offset: -1, curves: [circle] }, 100);
      const [left] = site.engine.combine("cut", site.body(plate), tool);
      return left ? { bodies: new Map(site.bodies).set(PLATE, left) } : {};
    },
  }),
  buildStep({
    type: "rounding",
    version: 1,
    fields: { edges: { kind: "list", of: { kind: "reference", to: ["edge"] }, min: 1, max: 100 }, radius: LENGTH },
    run({ edges, radius }, site) {
      const picked = edges.map((edge, at) => ({ item: `edge_${at + 1}`, edge: site.find(edge).index }));
      return {
        bodies: new Map(site.bodies).set(PLATE, site.engine.round(site.step, site.body(plate), picked, radius)),
      };
    },
  }),
  buildStep({
    type: "face-probe",
    version: 1,
    fields: { face: { kind: "reference", to: ["face"] }, offset: LENGTH, flipped: { kind: "flag" } },
    run({ face }, site) {
      site.find(face);
      return {};
    },
  }),
];
