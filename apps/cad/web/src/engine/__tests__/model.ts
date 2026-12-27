import { fileURLToPath } from "node:url";
import type { PartReference } from "../../design/references";
import type { Body, Engine, Profile } from "../engine";
import { type Found, find, type Part, referenceTo } from "../find";
import { OcctEngine } from "../occt";
import type { Point, Topology } from "../topology";

const wasm = fileURLToPath(import.meta.resolve("occt-wasm/dist/occt-wasm.wasm"));

/** One engine for a whole test file, given its bytes because the tests have no server to fetch them from. */
export const engine: Engine = await OcctEngine.start(await Bun.file(wasm).arrayBuffer());

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly depth: number;
  /** Where it starts and how far it goes, along z. */
  readonly z?: number;
  readonly height: number;
}

/** Stand-ins for the steps that the modeling features will add. */
export type TestStep =
  | ({ readonly id: string; readonly do: "join" | "cut" } & Box)
  | {
      readonly id: string;
      readonly do: "join" | "cut";
      readonly x: number;
      readonly y: number;
      readonly z?: number;
      readonly radius: number;
      readonly height: number;
    }
  | { readonly id: string; readonly do: "round"; readonly edges: readonly PartReference[]; readonly radius: number };

export function rectangle({ x, y, width, depth, z = 0 }: Omit<Box, "height">): Profile {
  const corners = [
    [x, y],
    [x + width, y],
    [x + width, y + depth],
    [x, y + depth],
  ] as const;
  const names = ["front", "right", "back", "left"];
  const curves = corners.map((from, at) => ({
    item: names[at] ?? "",
    kind: "line" as const,
    from,
    to: corners[(at + 1) % 4] ?? from,
  }));
  return { plane: "xy", offset: z, curves };
}

export function circle(x: number, y: number, radius: number, z = 0): Profile {
  return { plane: "xy", offset: z, curves: [{ item: "round", kind: "circle", centre: [x, y], radius }] };
}

export class Refused extends Error {
  constructor(readonly found: Extract<Found, { ok: false }>) {
    super(found.reason);
  }
}

export interface Model {
  readonly bodies: readonly Body[];
  readonly topologies: readonly Topology[];
}

const modelOf = (bodies: readonly Body[]): Model => ({
  bodies,
  topologies: bodies.map((body) => engine.topology(body)),
});

function rounded({ bodies, topologies }: Model, step: Extract<TestStep, { do: "round" }>) {
  const picked = step.edges.map((reference, at) => {
    const found = find(topologies, reference);
    if (!found.ok) throw new Refused(found);
    return { item: `edge_${at + 1}`, edge: found.part.index, body: found.part.body };
  });
  return bodies.map((body, at) => {
    const edges = picked.filter((edge) => edge.body === at);
    return edges.length ? engine.round(step.id, body, edges, step.radius) : body;
  });
}

function solid(step: Exclude<TestStep, { do: "round" }>) {
  const profile = "radius" in step ? circle(step.x, step.y, step.radius, step.z) : rectangle(step);
  return engine.extrude(step.id, profile, step.height);
}

/** Run the steps in order, each on every body so far. */
export function build(steps: readonly TestStep[]): Model {
  let bodies: readonly Body[] = [];
  for (const step of steps) {
    if (step.do === "round") bodies = rounded(modelOf(bodies), step);
    else if (!bodies.length) bodies = [solid(step)];
    else {
      const tool = solid(step);
      bodies = bodies.flatMap((body) => engine.combine(step.do, body, tool));
    }
  }
  return modelOf(bodies);
}

const lists = { face: "faces", edge: "edges", corner: "corners" } as const;
export type Kind = keyof typeof lists;

export function partsIn({ topologies }: Model, kind: Kind): readonly (Part & { readonly centre: Point })[] {
  return topologies.flatMap((topology, body) =>
    topology[lists[kind]].map(({ centre }, index) => ({ body, index, centre })),
  );
}

const near = (a: Point, b: Point) => a.every((value, at) => Math.abs(value - (b[at] ?? Number.NaN)) < 1e-4);

/** What a person would save by picking the part whose middle is here. */
export function pick(model: Model, kind: Kind, centre: Point) {
  const [part, ...others] = partsIn(model, kind).filter((other) => near(other.centre, centre));
  if (!part || others.length) throw new Error(`${others.length + (part ? 1 : 0)} parts at ${centre.join(", ")}`);
  const reference = referenceTo(model.topologies, kind, part);
  if (!reference) throw new Error("It cannot be told from another part");
  return reference;
}

/** Where the part is now, or why it was not found. */
export function locate(model: Model, reference: PartReference): Point | "missing" | "ambiguous" {
  const found = find(model.topologies, reference);
  if (!found.ok) return found.reason;
  const { body, index } = found.part;
  const centre = model.topologies[body]?.[lists[reference.kind]][index]?.centre;
  if (!centre) throw new Error("Found a part that is not there");
  return centre.map((value) => Math.round(value * 1e4) / 1e4 + 0) as unknown as Point;
}
