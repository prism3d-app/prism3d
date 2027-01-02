import { evaluate } from "../../design/formula/evaluate";
import { parameterValues } from "../../design/formula/parameters";
import { canChooseEnd, type Depth } from "./extrude-draft";
import { formulaMessage } from "./size-messages";
import { withUnit } from "./sketch-input";

export type Side = "text" | "opposite";
export const twoSideLabels = { text: "Side 1 distance", opposite: "Side 2 distance" } as const;

function depthValue(draft: Depth, side: Side) {
  const text = draft[side];
  if (text === undefined) return undefined;
  const params = parameterValues(draft.base.design.parameters);
  return params.ok ? evaluate(withUnit(text, draft.base.design.units), "length", params.values) : undefined;
}

export function depthOf(draft: Depth, side: Side = "text") {
  const result = depthValue(draft, side);
  return result?.ok && result.value > 0 ? result.value : undefined;
}

function invalidSide(draft: Depth): Side {
  return draft.opposite !== undefined && depthOf(draft) !== undefined ? "opposite" : "text";
}

export function depthIssue(draft: Depth) {
  const side = invalidSide(draft);
  const result = depthValue(draft, side);
  const message =
    result && !result.ok
      ? formulaMessage[result.problem.reason]
      : "Enter a depth greater than zero, for example 10 mm.";
  return draft.opposite === undefined ? message : `${side === "text" ? "Side 1" : "Side 2"}: ${message}`;
}

/** The end condition, not an unused depth field, decides whether the draft can build. */
export function hasExtent(draft: Depth) {
  if (draft.end === "face") return draft.endFace !== undefined;
  if (draft.end === "through") return canChooseEnd(draft);
  return depthOf(draft) !== undefined && (draft.opposite === undefined || depthOf(draft, "opposite") !== undefined);
}

export const depthFieldId = (side: Side) => (side === "text" ? "cad-extrude-depth" : "cad-extrude-opposite");

export const usesBothDistances = (draft: Depth) =>
  draft.opposite !== undefined || draft.step?.input["oppositeDistance"] !== undefined;

export function extentFocus(draft: Depth) {
  if (draft.end === "face") return "#cad-extrude-face";
  if (draft.end === "through") return "#cad-cut-through";
  return `#${depthFieldId(hasExtent(draft) ? "text" : invalidSide(draft))}`;
}
