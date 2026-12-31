import type { Reference } from "../design/references";
import { EngineFailure, type Point, type StraightEdge } from "../engine/engine";
import { onPlane } from "../engine/outline";
import { point } from "../engine/parts";
import { buildStep, type Site } from "./build-step";
import { StepFailure } from "./failure";

type AxisReference = Extract<Reference, { readonly kind: "item" | "edge" }>;

export type RevolveInput = {
  readonly profile: Extract<Reference, { readonly kind: "step" }>;
  readonly axis: AxisReference;
  readonly angle: string;
};

const fields = {
  profile: { kind: "reference", to: ["step"] },
  axis: { kind: "reference", to: ["item", "edge"] },
  angle: { kind: "formula", of: "angle" },
} as const;

/** An edge reference is unordered. Choose direction independently of the kernel's traversal. */
function forward(from: Point, to: Point) {
  for (const [axis, value] of from.entries()) {
    const other = to[axis] ?? value;
    if (value !== other) return value < other;
  }
  return true;
}

function modelAxis(site: Site, axis: Extract<AxisReference, { kind: "edge" }>): StraightEdge {
  const curve = site.edge(axis);
  if (curve?.kind !== "line") throw new EngineFailure("impossible");
  const { from, to } = curve;
  return forward(from, to) ? curve : { kind: "line", from: to, to: from };
}

function sketchAxis(site: Site, axis: Extract<AxisReference, { kind: "item" }>): StraightEdge {
  const sketch = site.sketch(axis);
  const curves = [
    ...sketch.curves.filter(({ item }) => !sketch.authored || sketch.authored.has(item)),
    ...(sketch.construction ?? []),
  ];
  const [curve, other] = curves.filter(({ item }) => item === axis.item);
  if (!curve || other) throw new StepFailure({ reason: other ? "ambiguous" : "missing", field: "input.axis" });
  if (curve.kind !== "line") throw new EngineFailure("impossible", [axis.item]);
  return { kind: "line", from: point(onPlane(sketch, curve.from)), to: point(onPlane(sketch, curve.to)) };
}

export const revolveStep = buildStep({
  type: "revolve",
  version: 1,
  fields,
  run({ profile, axis, angle }, site) {
    const sketch = site.sketch(profile);
    const line = axis.kind === "edge" ? modelAxis(site, axis) : sketchAxis(site, axis);
    const body = site.engine.revolve(site.step, sketch, line, angle);
    return { bodies: new Map(site.bodies).set(`${site.step}/1`, body) };
  },
});
