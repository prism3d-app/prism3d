import { type Check, isBodyId, isText, oneOf, optional, readShape } from "@prism3d/shared/cad/shape";
import { bodyStep, isStepId } from "./design";
import { type FaceName, faceStep, isFaceName } from "./names";

const origins = ["xy", "xz", "yz", "x", "y", "z"] as const;

/**
 * How to tell a face, edge or corner from others that came from the same place, as when a cut leaves two pieces of one
 * face. It has neither when there was only one.
 */
export interface Hint {
  /** Faces that touch this one and none of the others. */
  readonly near?: readonly FaceName[] | undefined;
  /** When no such face exists: how many there were, then how many of them come before this one along x, y and z. */
  readonly place?: readonly number[] | undefined;
}

export type FaceReference = Hint & { readonly kind: "face"; readonly face: FaceName };
/** The faces the edge lies between. */
export type EdgeReference = Hint & { readonly kind: "edge"; readonly faces: readonly FaceName[] };
/** The faces that meet there. */
export type CornerReference = Hint & { readonly kind: "corner"; readonly faces: readonly FaceName[] };
export type PartReference = FaceReference | EdgeReference | CornerReference;

/** What a step points at. */
export type Reference =
  | { readonly kind: "origin"; readonly name: (typeof origins)[number] }
  /** All of what a step made, such as a whole sketch. */
  | { readonly kind: "step"; readonly step: string }
  /** One thing inside a step, such as a line of a sketch. */
  | { readonly kind: "item"; readonly step: string; readonly item: string }
  | { readonly kind: "body"; readonly body: string }
  | PartReference;

const itemId = /^[a-z0-9_]{1,32}$/;
const isItemId = (value: unknown): value is string => isText(value) && itemId.test(value);

/** More than a real corner or hint needs. */
export const MAX_NAMES = 16;

const isNames =
  (min: number, max: number): Check<readonly FaceName[]> =>
  (value): value is readonly FaceName[] =>
    Array.isArray(value) && value.length >= min && value.length <= max && value.every(isFaceName);
const isPlace: Check<readonly number[]> = (value): value is readonly number[] =>
  Array.isArray(value) && value.length === 4 && value.every((count) => Number.isSafeInteger(count) && count >= 0);
const hint = { near: optional(isNames(1, MAX_NAMES)), place: optional(isPlace) };

const shapes = {
  origin: { kind: oneOf("origin"), name: oneOf(...origins) },
  step: { kind: oneOf("step"), step: isStepId },
  item: { kind: oneOf("item"), step: isStepId, item: isItemId },
  body: { kind: oneOf("body"), body: isBodyId },
  face: { kind: oneOf("face"), face: isFaceName, ...hint },
  edge: { kind: oneOf("edge"), faces: isNames(2, 2), ...hint },
  corner: { kind: oneOf("corner"), faces: isNames(3, MAX_NAMES), ...hint },
};

export function readReference(value: unknown): Reference | undefined {
  for (const shape of Object.values(shapes)) {
    const read = readShape(value, shape);
    if (read.ok) return read.value;
  }
  return undefined;
}

/** The steps that have to come first. The origin is always there. */
export function sourcesOf(reference: Reference): readonly string[] {
  switch (reference.kind) {
    case "origin":
      return [];
    case "body":
      return [bodyStep(reference.body)];
    case "face":
      return [faceStep(reference.face)];
    case "edge":
    case "corner":
      return [...new Set(reference.faces.map(faceStep))];
    default:
      return [reference.step];
  }
}

/** Every step a reference names, with those that only help to tell pieces apart. */
export function stepsNamedBy(reference: Reference): readonly string[] {
  const near = "near" in reference ? (reference.near ?? []) : [];
  return [...sourcesOf(reference), ...near.map(faceStep)];
}

/** Two references that were read are the same thing when they are written the same. */
export const sameReference = (a: Reference, b: Reference) => JSON.stringify(a) === JSON.stringify(b);
