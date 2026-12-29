import { type ExtrudeInput, extrudeInputOf } from "../../build/extrude";
import type { Design, Step } from "../../design/design";
import { evaluate } from "../../design/formula/evaluate";
import { parameterValues } from "../../design/formula/parameters";
import type { DesignState } from "../../design/history";
import type { OpenDesign } from "../../open/open-design";
import { readSketch, type SketchShape, sketchInputOf } from "../../sketch/sketch";
import type { Choice } from "./extrude-controls";
import { withUnit } from "./sketch-input";

export interface Editing {
  readonly open: OpenDesign;
  readonly base: DesignState;
}

export interface PickProfile extends Editing {
  readonly phase: "pick";
  readonly choices: readonly Choice[];
  readonly shown?: Choice | undefined;
}

export interface Depth extends Editing {
  readonly phase: "depth";
  readonly source: Step;
  readonly shape: SketchShape;
  readonly step?: Step | undefined;
  readonly text: string;
  readonly issue?: string | undefined;
  readonly committing?: boolean;
}

export function available(open: OpenDesign | undefined): open is OpenDesign {
  return !!open && !open.editing?.readOnly && !open.shown.unavailable && !open.shown.stopped && !open.shown.isBuilding;
}

export function profile(step: Step, design: Design): Choice | undefined {
  const input = sketchInputOf(step);
  return input && { step, shape: step.enabled ? readSketch(input, design) : undefined };
}

export function existing(open: OpenDesign, step: Step): Depth | undefined {
  const input = extrudeInputOf(step);
  if (!input) return undefined;
  const base = open.shown.state;
  const source = base.design.steps.find(({ id }) => id === input.profile.step);
  const shape = source && profile(source, base.design)?.shape;
  if (source && shape) return { phase: "depth", open, base, source, shape, step, text: input.distance };
  return undefined;
}

export function inputOf({ source, text, base }: Depth): ExtrudeInput {
  return { profile: { kind: "step", step: source.id }, distance: withUnit(text, base.design.units) };
}

export function depthOf(draft: Depth) {
  const params = parameterValues(draft.base.design.parameters);
  if (!params.ok) return undefined;
  const result = evaluate(inputOf(draft).distance, "length", params.values);
  return result.ok && result.value > 0 ? result.value : undefined;
}

export function extrudeCommand(draft: Depth) {
  const input = inputOf(draft);
  if (draft.step) return { type: "step.change", step: draft.step.id, input };
  const names = new Set(draft.base.design.steps.map(({ name }) => name));
  let n = 1;
  while (names.has(`Extrude ${n}`)) n++;
  return { type: "step.add", step: "extrude", name: `Extrude ${n}`, input };
}
