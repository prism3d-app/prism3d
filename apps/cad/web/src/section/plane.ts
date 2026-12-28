import { type Bounds, boundsOf, type ClipPlane, type Vector } from "@prism3d/shared/viewport";
import type { Units } from "../design/design";
import { quantityOf } from "../design/formula/evaluate";
import { isKind, unit } from "../design/formula/quantity";
import type { Model, Picked } from "../select/parts";

const planes = {
  front: { normal: [0, -1, 0], label: "Front plane" },
  top: { normal: [0, 0, 1], label: "Top plane" },
  side: { normal: [1, 0, 0], label: "Right plane" },
} as const;

type Standard = keyof typeof planes;

export const planeOptions = Object.entries(planes).map(([id, { label }]) => ({ id, label }));

export interface Anchor {
  readonly source: Standard | "face";
  readonly normal: Vector;
  readonly point: Vector;
  readonly label: string;
}

export interface Section {
  readonly anchor: Anchor;
  readonly distance: number;
  readonly flipped: boolean;
}

const negate = ([x, y, z]: Vector): Vector => [0 - x, 0 - y, 0 - z];
export const dot = ([x, y, z]: Vector, [a, b, c]: Vector) => x * a + y * b + z * c;
export const along = ([x, y, z]: Vector, [a, b, c]: Vector, amount: number): Vector => [
  x + a * amount,
  y + b * amount,
  z + c * amount,
];

const boxes = new WeakMap<Model["mesh"], Bounds | null>();

export function visibleCenter(models: readonly Model[]): Vector | undefined {
  const low: [number, number, number] = [Infinity, Infinity, Infinity];
  const high: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const { mesh, isHidden } of models) {
    if (isHidden) continue;
    const box = boxes.get(mesh) ?? boundsOf(mesh);
    boxes.set(mesh, box);
    if (!box) continue;
    for (const axis of [0, 1, 2] as const) {
      low[axis] = Math.min(low[axis], box[0][axis]);
      high[axis] = Math.max(high[axis], box[1][axis]);
    }
  }
  if (!Number.isFinite(low[0])) return undefined;
  return [(low[0] + high[0]) / 2, (low[1] + high[1]) / 2, (low[2] + high[2]) / 2];
}

/** The standard planes pass through the design origin; start at the middle of the visible solid. */
export function standardSection(name: string, center: Vector | undefined): Section | undefined {
  if (!isStandard(name)) return undefined;
  const { normal, label } = planes[name];
  return {
    anchor: { source: name, normal, label, point: [0, 0, 0] },
    distance: center ? -dot(normal, center) : 0,
    flipped: false,
  };
}

function isStandard(name: string): name is Standard {
  return Object.hasOwn(planes, name);
}

export function flatFace(models: readonly Model[], part: Picked | undefined) {
  if (part?.kind !== "face") return undefined;
  const model = models.find(({ id }) => id === part.body);
  if (!model || model.isHidden) return undefined;
  const form = model.parts?.forms[part.index];
  const face = model.parts?.topology.faces[part.index];
  return form?.kind === "flat" && face ? { normal: form.normal, point: face.centre } : undefined;
}

export function planeOf({ anchor, distance, flipped }: Section): ClipPlane {
  const offset = dot(anchor.normal, anchor.point) - distance;
  return flipped ? { normal: negate(anchor.normal), offset: -offset } : { normal: anchor.normal, offset };
}

export function handlePoint({ anchor, distance }: Section, center: Vector | undefined): Vector {
  const at = center ?? anchor.point;
  const toPlane = dot(anchor.normal, anchor.point) - distance - dot(anchor.normal, at);
  return along(at, anchor.normal, toPlane);
}

export function readDistance(text: string, units: Units) {
  if (!text.trim()) return undefined;
  const quantity = quantityOf(text, new Map());
  if ("reason" in quantity) return undefined;
  const value = isKind(quantity, "number") ? quantity.value * unitInMillimetres(units) : quantity.value;
  return (isKind(quantity, "number") || isKind(quantity, "length")) && Number.isFinite(Math.fround(value))
    ? value
    : undefined;
}

export function showDistance(mm: number, units: Units) {
  const value = mm / unitInMillimetres(units);
  const rounded = Number(value.toPrecision(8));
  return `${rounded} ${units}`;
}

export const unitInMillimetres = (units: Units) => unit(units)?.value ?? 1;
