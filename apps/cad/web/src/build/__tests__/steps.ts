import type { Design, Json, Step } from "../../design/design";
import type { PartReference } from "../../design/references";
import { StepTypes } from "../../design/step-types";
import { engine as real, rectangle } from "../../engine/__tests__/model";
import type { Body, Edge, Engine, MeasurePart, Topology } from "../../engine/engine";
import { type BuildStep, buildStep, type Site } from "../build-step";
import { extrudeStep } from "../extrude";

/** Stand-ins with real shapes. The features that add real steps own theirs. */
const sketch = buildStep({
  type: "sketch",
  version: 1,
  fields: {
    x: { kind: "formula", of: "length" },
    width: { kind: "formula", of: "length" },
    z: { kind: "formula", of: "length", optional: true },
  },
  run: ({ x, width, z = 0 }) => ({ sketch: rectangle({ x, y: 0, width, depth: 20, z }) }),
});

/** The body keeps its ID when it stays in one piece. Several pieces are new bodies. */
function cut(site: Site, target: string, tool: Body) {
  const body = site.body({ kind: "body", body: target });
  const pieces = site.engine.combine("cut", body, tool);
  const bodies = new Map([...site.bodies].filter(([id]) => id !== target));
  for (const [at, piece] of pieces.entries()) bodies.set(pieces.length > 1 ? `${site.step}/${at + 1}` : target, piece);
  return { bodies };
}

const slot = buildStep({
  type: "slot",
  version: 1,
  fields: {
    from: { kind: "reference", to: ["step"] },
    height: { kind: "formula", of: "length" },
    cut: { kind: "reference", to: ["body"] },
  },
  run: ({ from, height, cut: target }, site) => {
    const tool = site.engine.extrude(site.step, site.sketch(from), height);
    return cut(site, target.body, tool);
  },
});

const round = buildStep({
  type: "round",
  version: 1,
  fields: {
    edges: { kind: "list", of: { kind: "reference", to: ["edge"] }, min: 1, max: 9 },
    radius: { kind: "formula", of: "length" },
  },
  run: ({ edges, radius }, site) => {
    const found = edges.map((edge, at) => ({ ...site.find(edge), item: `edge_${at + 1}` }));
    const bodies = new Map(site.bodies);
    for (const [id, body] of site.bodies) {
      const own = found.filter((edge) => edge.body === id).map(({ item, index }) => ({ item, edge: index }));
      if (own.length) bodies.set(id, site.engine.round(site.step, body, own, radius));
    }
    return { bodies };
  },
});

export const kinds: readonly BuildStep[] = [sketch, extrudeStep, slot, round];
export const types = new StepTypes(kinds);

const step = (id: string, type: string, input: Step["input"]): Step => ({
  id,
  type,
  version: 1,
  name: id,
  enabled: true,
  madeBy: "person",
  input,
});
export const sketched = (id: string, x: string, width: string, z = "0 mm") => step(id, "sketch", { x, width, z });
export const raised = (id: string, profile: string, distance: string) =>
  step(id, "extrude", { profile: { kind: "step", step: profile }, distance });
export const cutting = (id: string, from: string, body: string, height = "20 mm") =>
  step(id, "slot", { from: { kind: "step", step: from }, height, cut: { kind: "body", body } });
export const rounded = (id: string, edges: readonly PartReference[], radius = "1 mm") =>
  step(id, "round", { edges: edges as unknown as readonly Json[], radius });

/** A plate `width` wide and 10 mm high, with a slot 4 mm deep across it that leaves its top in two pieces. */
export const slotted: Design = {
  units: "mm",
  parameters: [
    { id: "p_width", name: "width", kind: "length", value: "40 mm", note: "" },
    { id: "p_slot", name: "slot", kind: "length", value: "15 mm", note: "" },
  ],
  steps: [
    sketched("s_base", "0 mm", "width"),
    raised("s_plate", "s_base", "10 mm"),
    sketched("s_line", "slot", "10 mm", "6 mm"),
    cutting("s_slot", "s_line", "s_plate/1"),
  ],
  bodies: [],
};

/** The front edge of the top, to the left of the slot. */
export const leftEdge: PartReference = {
  kind: "edge",
  faces: ["s_plate/end", "s_plate/side/front"],
  near: ["s_plate/side/left", "s_slot/side/left"],
};

const swapped = <T>(items: readonly T[]) => items.toReversed();

/** The same body with everything in it listed the other way round. */
export function renumbered({ faces, edges, corners }: Topology): Topology {
  const all = (count: number) => (places: readonly number[]) => swapped(places.map((at) => count - 1 - at));
  const [ofFaces, ofCorners] = [all(faces.length), all(corners.length)];
  const edge = (one: Edge) => ({ ...one, faces: ofFaces(one.faces), corners: ofCorners(one.corners) });
  return {
    faces: swapped(faces.map((face) => ({ ...face, names: swapped(face.names) }))),
    edges: swapped(edges.map(edge)),
    corners: swapped(corners.map((corner) => ({ ...corner, faces: ofFaces(corner.faces) }))),
  };
}

/**
 * An engine that gives the same shapes other numbers in another order, as a different or newer one would. It also counts
 * what it was asked to make and what it still holds.
 */
export class OtherEngine implements Engine {
  readonly #bodies = new Map<Body, Body>();
  readonly made: string[] = [];
  #next = 1_000_000;

  constructor(private readonly fail: (step: string) => void = () => undefined) {}

  get held() {
    return this.#bodies.size;
  }

  inspectStep(...given: Parameters<Engine["inspectStep"]>) {
    return real.inspectStep(...given);
  }

  importStep(...given: Parameters<Engine["importStep"]>) {
    const read = real.importStep(...given);
    if (read.status !== "ready") return read;
    // The occurrence order, unlike kernel handles and topology indexes, is part of the import contract.
    return { status: read.status, bodies: read.bodies.map((body) => this.#hold(body)) };
  }

  extrude(...given: Parameters<Engine["extrude"]>) {
    this.#note(given[0]);
    return this.#hold(real.extrude(...given));
  }
  revolve(...given: Parameters<Engine["revolve"]>) {
    this.#note(given[0]);
    return this.#hold(real.revolve(...given));
  }
  combine(how: "join" | "cut" | "keep", body: Body, tool: Body) {
    return swapped(real.combine(how, this.#real(body), this.#real(tool)).map((piece) => this.#hold(piece)));
  }
  round(name: string, body: Body, edges: readonly { item: string; edge: number }[], radius: number) {
    this.#note(name);
    const last = real.topology(this.#real(body)).edges.length - 1;
    const own = edges.map(({ item, edge }) => ({ item, edge: last - edge }));
    return this.#hold(real.round(name, this.#real(body), own, radius));
  }
  topology(body: Body) {
    return renumbered(real.topology(this.#real(body)));
  }
  draw(body: Body, tolerance: number) {
    const { mesh, faces, forms, lines } = real.draw(this.#real(body), tolerance);
    const smooth = lines.smooth.map((edges) => edges.map((edge) => lines.edges.length - 1 - edge));
    return {
      mesh,
      faces: swapped(faces.map((range) => ({ ...range, face: faces.length - 1 - range.face }))),
      forms: swapped(forms),
      lines: {
        points: lines.points,
        edges: swapped(lines.edges),
        smooth: swapped(smooth),
        curves: swapped(lines.curves),
      },
    };
  }
  flatFace(body: Body, index: number) {
    const part = this.#measurePart({ body, kind: "face", index });
    return part === undefined ? undefined : real.flatFace(part.body, part.index);
  }
  edgeCurve(body: Body, edge: number) {
    const part = this.#measurePart({ body, kind: "edge", index: edge });
    return part === undefined ? undefined : real.edgeCurve(part.body, part.index);
  }
  edgeLength(body: Body, edge: number) {
    const part = this.#measurePart({ body, kind: "edge", index: edge });
    return part === undefined ? undefined : real.edgeLength(part.body, part.index);
  }
  shortestDistance(first: MeasurePart, second: MeasurePart) {
    const a = this.#measurePart(first);
    const b = this.#measurePart(second);
    return a === undefined || b === undefined ? undefined : real.shortestDistance(a, b);
  }
  bodySize(body: Body) {
    const own = this.#bodies.get(body);
    return own === undefined ? undefined : real.bodySize(own);
  }
  bounds(body: Body) {
    return real.bounds(this.#real(body));
  }

  faceArea(part: MeasurePart) {
    const own = this.#measurePart(part);
    return own === undefined ? undefined : real.faceArea(own);
  }
  radius(part: MeasurePart) {
    const own = this.#measurePart(part);
    return own === undefined ? undefined : real.radius(own);
  }
  angle(first: MeasurePart, second: MeasurePart) {
    const a = this.#measurePart(first);
    const b = this.#measurePart(second);
    return a === undefined || b === undefined ? undefined : real.angle(a, b);
  }
  volume = (body: Body) => real.volume(this.#real(body));
  centre = (body: Body) => real.centre(this.#real(body));
  mesh = (body: Body, detail: Parameters<Engine["mesh"]>[1]) => real.mesh(this.#real(body), detail);
  step = (bodies: readonly Body[]) => real.step(bodies.map((body) => this.#real(body)));

  release(body: Body) {
    real.release(this.#real(body));
    this.#bodies.delete(body);
  }

  #measurePart(part: MeasurePart): MeasurePart | undefined {
    const body = this.#bodies.get(part.body);
    if (body === undefined || !Number.isInteger(part.index)) return undefined;
    const { faces, edges, corners } = real.topology(body);
    const lengths = { face: faces.length, edge: edges.length, corner: corners.length };
    return { body, kind: part.kind, index: lengths[part.kind] - 1 - part.index };
  }

  #note(name: string) {
    this.fail(name);
    this.made.push(name);
  }
  #hold(body: Body): Body {
    const other = { handle: --this.#next };
    this.#bodies.set(other, body);
    return other;
  }
  #real(other: Body) {
    const body = this.#bodies.get(other);
    if (!body) throw new Error("A body was used after it was released");
    return body;
  }
}
