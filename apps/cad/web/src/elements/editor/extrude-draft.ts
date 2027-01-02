import type { ViewportClick } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import {
  type CutInput,
  type ExtrudeInput,
  extrusionInputOf,
  faceExtrusionStep,
  throughCutVersion,
} from "../../build/extrude";
import type { FaceExtrudeInput } from "../../build/face-end";
import type { Step } from "../../design/design";
import { evaluate } from "../../design/formula/evaluate";
import { parameterValues } from "../../design/formula/parameters";
import type { DesignState } from "../../design/history";
import { type FaceReference, readReference } from "../../design/references";
import { profileIssue } from "../../engine/profile";
import type { OpenDesign } from "../../open/open-design";
import { pickAt } from "../../select/pick";
import { readSketch, type SketchInput, sketchInputOf } from "../../sketch/sketch";
import { namedBodies } from "./bodies";
import type { Choice } from "./extrude-controls";
import type { PreviewShape } from "./extrude-geometry";
import { formulaMessage } from "./size-messages";
import { sketchFrame } from "./sketch-face";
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
  readonly shape: PreviewShape;
  readonly step?: Step | undefined;
  readonly text: string;
  readonly end?: "through" | "face" | undefined;
  readonly endFace?: FaceReference | undefined;
  readonly faceName?: string | undefined;
  readonly target?: CutTarget | undefined;
  readonly reverse?: boolean | undefined;
  readonly issue?: string | undefined;
  readonly committing?: boolean;
}

export type CutTarget = ReturnType<typeof namedBodies>[number];

export interface PickTarget {
  readonly phase: "target";
  readonly draft: Depth;
  readonly targets: readonly CutTarget[];
  readonly pointed?: CutTarget | undefined;
}

export type Mode = PickProfile | PickTarget | Depth;

export function statusOf(mode: Mode | undefined) {
  if (mode?.phase === "pick") return "Select a closed profile to extrude";
  if (mode?.phase === "target") return "Select the body to cut";
  const result = mode?.target ? "Cut" : "Extrude";
  const extent = mode?.end === "through" ? " · Through all" : mode?.end === "face" ? " · Up to face" : "";
  return `${result} preview${extent} · ${mode?.step ? "Changes not saved" : "Not added yet"}`;
}

export function targetsOf(open: OpenDesign) {
  return namedBodies(open.shown);
}

export function targetChoice(draft: Depth): PickTarget {
  const targets = targetsOf(draft.open);
  return { phase: "target", draft, targets, pointed: targets[0] };
}

export function targetAt(mode: PickTarget, view: ViewportView | null, click: ViewportClick) {
  const sight = view?.sight;
  if (!sight) return undefined;
  const pick = pickAt(mode.draft.open.drawing.selection.models, sight, click, "body");
  return mode.targets.find(({ id }) => id === pick?.body);
}

export function available(open: OpenDesign | undefined): open is OpenDesign {
  return !!open && !open.editing?.readOnly && !open.shown.unavailable && !open.shown.stopped && !open.shown.isBuilding;
}

export function profile(step: Step, open: OpenDesign): Choice | undefined {
  const input = sketchInputOf(step);
  if (!input) return undefined;
  const shape = step.enabled ? profileShape(input, step.id, open) : undefined;
  const issue = shape && "curves" in shape ? profileIssue(shape) : undefined;
  return issue ? { step, issue } : { step, shape };
}

export function startProfile(open: OpenDesign): PickProfile {
  const base = open.shown.state;
  const choices = base.design.steps.flatMap((step) => profile(step, open) ?? []);
  return { phase: "pick", open, base, choices, shown: choices[0] };
}

function profileShape(input: SketchInput, id: string, open: OpenDesign): PreviewShape | undefined {
  const shape = readSketch(input, open.shown.state.design);
  if (!shape || !input.face) return shape;
  const frame = sketchFrame(open, id);
  return frame && { ...shape, frame };
}

function savedDepth(input: ExtrudeInput | CutInput | FaceExtrudeInput): Pick<Depth, "text" | "end" | "endFace"> {
  if (!("end" in input)) return { text: input.distance };
  return { text: "10 mm", end: input.end, ...("endFace" in input && { endFace: input.endFace }) };
}

function savedFace(step: Step): FaceExtrudeInput | undefined {
  if (step.type !== "extrude" || step.version < faceExtrusionStep.version || step.input["end"] !== "face")
    return undefined;
  const profile = readReference(step.input["profile"]);
  const endFace = readReference(step.input["endFace"]);
  const target = readReference(step.input["target"]);
  if (profile?.kind !== "step" || endFace?.kind !== "face") return undefined;
  return {
    end: "face",
    profile,
    endFace,
    ...(target?.kind === "body" && { target }),
    reverse: step.input["reverse"] === true,
  };
}

export function existing(open: OpenDesign, step: Step): Depth | undefined {
  const input = savedFace(step) ?? extrusionInputOf(step);
  if (!input) return undefined;
  const base = open.shown.state;
  const source = base.design.steps.find(({ id }) => id === input.profile.step);
  const shape = source && profile(source, open)?.shape;
  if (!source || !shape) return undefined;
  const draft = {
    phase: "depth",
    open,
    base,
    source,
    shape,
    step,
    ...savedDepth(input),
  } as const;
  return applySavedTarget(draft, input);
}

function applySavedTarget(draft: Depth, input: ExtrudeInput | CutInput | FaceExtrudeInput) {
  if (!("target" in input) || !input.target) return draft;
  const target = targetsOf(draft.open).find(({ id }) => id === input.target?.body);
  return target && { ...draft, target, reverse: input.reverse };
}

/** A new cut into its support goes inward. Reopened cuts use only their stored direction. */
export function reverseCut({ step, target, shape, reverse }: Depth) {
  return target !== undefined && (step ? reverse === true : shape.frame?.support === target.id);
}

export const canChooseEnd = ({ target, step }: Depth) => !!target && (!step || step.version >= throughCutVersion);

export const faceInputOf = (draft: Depth): FaceExtrudeInput | undefined =>
  draft.end === "face" && draft.endFace
    ? {
        profile: { kind: "step", step: draft.source.id },
        end: "face",
        endFace: draft.endFace,
        ...(draft.target && { target: { kind: "body", body: draft.target.id } }),
        ...(reverseCut(draft) && { reverse: true }),
      }
    : undefined;

export function inputOf(draft: Depth): ExtrudeInput | CutInput {
  const { source, text, base, target } = draft;
  const profile = { kind: "step", step: source.id } as const;
  const depth = { profile, distance: withUnit(text, base.design.units) };
  if (!target) return depth;
  const cut = {
    profile,
    target: { kind: "body", body: target.id },
    ...(reverseCut(draft) && { reverse: true }),
  } as const;
  return draft.end === "through" ? { ...cut, end: "through" } : { ...depth, ...cut };
}

export function depthValue(draft: Depth) {
  const params = parameterValues(draft.base.design.parameters);
  return params.ok ? evaluate(withUnit(draft.text, draft.base.design.units), "length", params.values) : undefined;
}

export function depthOf(draft: Depth) {
  const result = depthValue(draft);
  return result?.ok && result.value > 0 ? result.value : undefined;
}

export function depthIssue(draft: Depth) {
  const result = depthValue(draft);
  return result && !result.ok
    ? formulaMessage[result.problem.reason]
    : "Enter a depth greater than zero, for example 10 mm.";
}

/** The end condition, not an unused depth field, decides whether the draft can build. */
export function hasExtent(draft: Depth) {
  if (draft.end === "face") return draft.endFace !== undefined;
  return draft.end === "through" ? canChooseEnd(draft) : depthOf(draft) !== undefined;
}

export const extentFocus = ({ end }: Depth) =>
  end === "face" ? "#cad-extrude-face" : end === "through" ? "#cad-cut-through" : "#cad-extrude-depth";

export function chooseEnd(draft: Depth, end: Depth["end"]): Depth {
  if (end === "through" && !canChooseEnd(draft)) return draft;
  return draft.end !== end ? { ...draft, end, endFace: undefined, faceName: undefined, issue: undefined } : draft;
}

export function extrudeCommand(draft: Depth) {
  const face = faceInputOf(draft);
  const input = face ?? inputOf(draft);
  if (draft.step)
    return {
      type: "step.change",
      step: draft.step.id,
      input,
      ...(face && draft.step.version < faceExtrusionStep.version && { version: faceExtrusionStep.version }),
    };
  const names = new Set(draft.base.design.steps.map(({ name }) => name));
  let n = 1;
  while (names.has(`Extrude ${n}`)) n++;
  return { type: "step.add", step: "extrude", name: `Extrude ${n}`, input };
}
