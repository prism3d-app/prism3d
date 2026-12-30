import type { Design } from "../../design/design";
import { readConstruction } from "../../sketch/construction";
import type { SketchInput } from "../../sketch/sketch";

/** The construction lines to draw with a sketch, even while its shape is not usable yet. */
export const guidesOf = ({
  input,
  base,
}: {
  readonly input: SketchInput;
  readonly base: { readonly design: Design };
}) => readConstruction(input.construction, base.design) ?? [];
