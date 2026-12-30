import type { Units } from "../../design/design";
import type { SketchInput, SketchShape } from "../../sketch/sketch";
import type { PathDraft, PathField, resolved } from "./path-draft";
import { type SizedInput, sizeIn } from "./sketch-input";

export function linkedRadius(input: SketchInput, id: string) {
  return input.links?.some((link) => link.kind === "equalRadius" && link.item === id);
}

export function linkedPosition(input: SketchInput) {
  return input.links?.some((link) => link.kind !== "equalRadius");
}

/** Display resolved values only in the read-only fields. Keep formulas in the draft. */
export function shownCircle(input: SizedInput, shape: SketchShape | undefined, units: Units) {
  if (input.shape !== "circle" || shape?.shape !== "circle" || !input.links?.length) return input;
  return {
    ...input,
    ...(linkedPosition(input) && { x: sizeIn(shape.x, units), y: sizeIn(shape.y, units) }),
    ...(linkedRadius(input, "rim") && { diameter: sizeIn(shape.diameter, units) }),
  };
}

export function linkedArcFields(
  draft: PathDraft,
  shape: ReturnType<typeof resolved>,
): Partial<Record<PathField, string>> {
  const { edit, input, base } = draft;
  if (!edit || !input.links?.length) return {};
  const arc = shape?.curves.find((curve) => curve.item === edit);
  if (arc?.kind !== "arc") return {};
  const { units } = base.design;
  return {
    ...(linkedRadius(input, edit) && { radius: sizeIn(arc.radius, units) }),
    ...(linkedPosition(input) && { x: sizeIn(arc.centre[0], units), y: sizeIn(arc.centre[1], units) }),
  };
}
