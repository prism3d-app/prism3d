import { bodyStep, isBodyId, isStepId } from "./design";
import { isText, oneOf, readShape } from "./shape";

const origins = ["xy", "xz", "yz", "x", "y", "z"] as const;

/** What a step points at. Faces, edges and corners join these once an engine proves they can be found again. */
export type Reference =
  | { readonly kind: "origin"; readonly name: (typeof origins)[number] }
  /** All of what a step made, such as a whole sketch. */
  | { readonly kind: "step"; readonly step: string }
  /** One thing inside a step, such as a line of a sketch. */
  | { readonly kind: "item"; readonly step: string; readonly item: string }
  | { readonly kind: "body"; readonly body: string };

const itemId = /^[a-z0-9_]{1,32}$/;
const isItemId = (value: unknown): value is string => isText(value) && itemId.test(value);

const shapes = {
  origin: { kind: oneOf("origin"), name: oneOf(...origins) },
  step: { kind: oneOf("step"), step: isStepId },
  item: { kind: oneOf("item"), step: isStepId, item: isItemId },
  body: { kind: oneOf("body"), body: isBodyId },
};

export function readReference(value: unknown): Reference | undefined {
  for (const shape of Object.values(shapes)) {
    const read = readShape(value, shape);
    if (read.ok) return read.value;
  }
  return undefined;
}

/** The step that has to come first. The origin is always there. */
export function sourceOf(reference: Reference) {
  if (reference.kind === "origin") return undefined;
  return reference.kind === "body" ? bodyStep(reference.body) : reference.step;
}

/** Two references that were read are the same thing when they are written the same. */
export const sameReference = (a: Reference, b: Reference) => JSON.stringify(a) === JSON.stringify(b);
