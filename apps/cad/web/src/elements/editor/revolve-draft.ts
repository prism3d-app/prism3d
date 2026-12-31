import type { RevolveInput } from "../../build/revolve";
import { revolveStep } from "../../build/revolve";
import type { Step } from "../../design/design";
import { evaluate } from "../../design/formula/evaluate";
import { parameterValues } from "../../design/formula/parameters";
import { readReference } from "../../design/references";
import { readStepInput } from "../../design/step-types";
import type { StraightEdge } from "../../engine/engine";
import { referenceTo } from "../../engine/find";
import { onPlane } from "../../engine/outline";
import { point } from "../../engine/parts";
import type { LineCurve } from "../../engine/profile";
import type { OpenDesign } from "../../open/open-design";
import type { Picked } from "../../select/parts";
import { rectangleProfile } from "../../sketch/rectangle";
import type { Choice } from "./extrude-controls";
import { type Editing, profile } from "./extrude-draft";
import type { PreviewShape } from "./extrude-geometry";
import { withUnit } from "./sketch-input";

export type ProfilePick = { readonly step: Step; readonly shape: PreviewShape };
export type AxisPick = {
  readonly reference: RevolveInput["axis"];
  readonly label: string;
  readonly line?: StraightEdge | undefined;
};

export interface AngleDraft extends Editing {
  readonly phase: "angle";
  readonly profile: ProfilePick;
  readonly axis: AxisPick;
  readonly text: string;
  readonly step?: Step | undefined;
  readonly issue?: AngleIssue | undefined;
}

export type AngleIssue = "angle" | "axis" | "changed" | "not-saved";

export type RevolveMode =
  | (Editing & { readonly phase: "profile"; readonly choices: readonly Choice[]; readonly shown?: Choice | undefined })
  | (Editing & {
      readonly phase: "axis";
      readonly profile: ProfilePick;
      readonly model: boolean;
      readonly prior?: AngleDraft | undefined;
      readonly issue?: string | undefined;
    })
  | AngleDraft;

export function sketchChoices(open: OpenDesign) {
  return open.shown.state.design.steps.flatMap((step) => profile(step, open) ?? []);
}

function lineOf(shape: PreviewShape, curve: LineCurve): StraightEdge {
  const plane = { plane: shape.plane, offset: 0, ...(shape.frame && { frame: shape.frame }) };
  return { kind: "line", from: point(onPlane(plane, curve.from)), to: point(onPlane(plane, curve.to)) };
}

export function sketchAxes({ step, shape }: ProfilePick) {
  const outline = "curves" in shape ? shape.curves : shape.shape === "rectangle" ? rectangleProfile(shape)?.curves : [];
  const make = (curve: LineCurve, label: string) => ({
    curve,
    label,
    reference: { kind: "item", step: step.id, item: curve.item } as const,
    line: lineOf(shape, curve),
  });
  return [
    ...(shape.construction ?? []).map((curve, at) => make(curve, `Construction line ${at + 1}`)),
    ...(outline ?? []).flatMap((curve) => (curve.kind === "line" ? [make(curve, `Sketch line · ${curve.item}`)] : [])),
  ];
}

export function edgeAxis(open: OpenDesign, part: Picked): AxisPick | undefined {
  if (part.kind !== "edge") return undefined;
  const { models } = open.drawing.selection;
  const body = models.findIndex(({ id }) => id === part.body);
  const model = models[body];
  const line = model?.parts?.lines.curves[part.index];
  if (line?.kind !== "line" || model?.isHidden) return undefined;
  const reference = referenceTo(
    models.map(({ parts }) => parts?.topology ?? { faces: [], edges: [], corners: [] }),
    "edge",
    { body, index: part.index },
  );
  return reference?.kind === "edge" ? { reference, label: "Straight model edge", line } : undefined;
}

function savedInput(step: Step) {
  if (step.type !== revolveStep.type || step.version !== revolveStep.version || !step.enabled) return undefined;
  const input = readStepInput(revolveStep, step.input);
  if (!input.ok) return undefined;
  return input.value;
}

function readInput(step: Step): RevolveInput | undefined {
  const input = savedInput(step);
  if (!input) return undefined;
  const source = readReference(input["profile"]);
  const ref = readReference(input["axis"]);
  const text = input["angle"];
  if (source?.kind !== "step" || (ref?.kind !== "item" && ref?.kind !== "edge") || typeof text !== "string")
    return undefined;
  return { profile: source, axis: ref, angle: text };
}

function savedAxis(selection: ProfilePick, ref: RevolveInput["axis"]): AxisPick {
  if (ref.kind === "edge") return { reference: ref, label: "Straight model edge" };
  const authored =
    ref.step === selection.step.id && sketchAxes(selection).find(({ reference }) => reference.item === ref.item);
  return authored || { reference: ref, label: ref.item };
}

export function existingRevolve(open: OpenDesign, step: Step): AngleDraft | undefined {
  const input = readInput(step);
  if (!input) return undefined;
  const base = open.shown.state;
  const sketch = base.design.steps.find(({ id }) => id === input.profile.step);
  const shape = sketch && profile(sketch, open)?.shape;
  if (!sketch || !shape) return undefined;
  const selection = { step: sketch, shape };
  const axis = savedAxis(selection, input.axis);
  return { phase: "angle", open, base, profile: selection, axis, text: input.angle, step };
}

export function revolveInput({ profile, axis, text }: AngleDraft): RevolveInput {
  return { profile: { kind: "step", step: profile.step.id }, axis: axis.reference, angle: withUnit(text, "deg") };
}

export function angleOf(draft: AngleDraft) {
  const parameters = parameterValues(draft.base.design.parameters);
  if (!parameters.ok) return undefined;
  const angle = evaluate(withUnit(draft.text, "deg"), "angle", parameters.values);
  return angle.ok && angle.value > 0 && angle.value <= 360 ? angle.value : undefined;
}

export function revolveCommand(draft: AngleDraft) {
  const input = revolveInput(draft);
  if (draft.step) return { type: "step.change", step: draft.step.id, input };
  const names = new Set(draft.base.design.steps.map(({ name }) => name));
  let next = 1;
  while (names.has(`Revolve ${next}`)) next++;
  return { type: "step.add", step: "revolve", name: `Revolve ${next}`, input };
}
