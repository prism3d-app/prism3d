import type { Design } from "../../design/design";
import type { FormulaReason } from "../../design/formula/evaluate";
import type { Refusal } from "../../design/refusal";

export const formulaMessage: Record<FormulaReason, string> = {
  syntax: "Check the formula and its units.",
  "unknown-name": "The formula uses an unknown size name.",
  kind: "This formula uses incompatible units or gives the wrong kind of value.",
  cycle: "A size can’t refer to itself, even through another size.",
  "not-finite": "The formula doesn’t give a finite value. Check for division by zero.",
  "too-long": "The formula is too long.",
};

export type SizeIssue =
  | ReturnType<typeof sizeRefusal>
  | { readonly reason: "unconfirmed"; readonly message: string; readonly at?: undefined };

export const unconfirmedSize = {
  reason: "unconfirmed",
  message: "CAD couldn’t confirm this change. Your draft is still here.",
} as const;

export const sizeNotices = {
  "parameter.add": "Size added.",
  "parameter.change": "Size changed.",
  "parameter.move": "Size moved. The model and formulas are unchanged.",
  "parameter.remove": "Size deleted.",
} as const;

export function sizeRefusal(
  refusal: Refusal,
  design: Design,
): {
  readonly reason: string;
  readonly message: string;
  readonly at?: string;
} {
  const at = "field" in refusal ? refusal.field : undefined;
  const reason = refusal.code === "formula" ? refusal.reason : refusal.code;
  return { reason, message: refusalMessage(refusal, design), ...(at && { at }) };
}

function refusalMessage(refusal: Refusal, design: Design) {
  switch (refusal.code) {
    case "formula": {
      const parameter = design.parameters.find(({ id }) => id === refusal.parameter);
      const step = design.steps.find(({ id }) => id === refusal.step);
      const location = parameter ? `${parameter.name} · Value or formula` : step && `${step.name} · ${refusal.field}`;
      const message = `${formulaMessage[refusal.reason]} The saved design is unchanged.`;
      return location ? `${location}: ${message}` : message;
    }
    case "invalid":
      if (refusal.field === "name") return "Use a unique size name without spaces. Don’t use a unit or function name.";
      if (refusal.field === "note") return "The description is too long.";
      return "Check the size fields.";
    case "too-large":
      return "This design can’t hold any more sizes.";
    case "changed":
    case "not-found":
      return "The design changed. Close this edit and reopen the size.";
    default:
      return "CAD couldn’t save this size.";
  }
}

export function refusedField(refusal: Refusal) {
  if (refusal.code === "formula") return "value";
  if (refusal.code === "invalid" && (refusal.field === "name" || refusal.field === "note")) return refusal.field;
  return undefined;
}
