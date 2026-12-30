import { isDigest } from "@prism3d/shared/cad";
import { isList, oneOf, readShape } from "@prism3d/shared/cad/shape";

const name = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const identifier = (value: unknown): value is string => typeof value === "string" && name.test(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const nonnegative = (value: unknown): value is number => finite(value) && value >= 0;
const positive = (value: unknown): value is number => finite(value) && value > 0;
const exactInteger = (value: unknown): value is number => finite(value) && Number.isSafeInteger(value) && value >= 0;
export const MAX_MESH_BYTES = 49_160;
const byteCount = (value: unknown): value is number => exactInteger(value) && value > 0 && value <= MAX_MESH_BYTES;

type Three<T> = readonly [T, T, T];
function triple<T>(item: (value: unknown) => value is T) {
  return (value: unknown): value is Three<T> => isList(value) && value.length === 3 && value.every(item);
}

const point = triple(finite);
const openingShape = {
  name: identifier,
  mouth: point,
  inward: point,
  depthMm: positive,
  diameterMm: positive,
  toleranceMm: positive,
  measuredDiameterMm: positive,
  errorMm: nonnegative,
  limitingFace: exactInteger,
};

type Opening = Extract<ReturnType<typeof readShape<typeof openingShape>>, { ok: true }>["value"];
const opening = (value: unknown): value is Opening | null => value === null || readShape(value, openingShape).ok;

const partShape = {
  id: identifier,
  recipe: isDigest,
  invocation: identifier,
  sha256: isDigest,
  bytes: byteCount,
  pose: triple(point),
  representation: oneOf("mesh.xyz32.tri32.v1"),
  space: oneOf("design"),
  units: oneOf("mm"),
  surfaceErrorMm: nonnegative,
  volumeMm3: positive,
  volumeErrorMm3: nonnegative,
  opening,
};
const indexShape = {
  version: (value: unknown): value is 1 => value === 1,
  design: isDigest,
  plan: isDigest,
  validator: isDigest,
  mode: oneOf("joined", "detachable"),
  surfaceToleranceMm: positive,
  parts: isList,
};

export type ReceiptPart = Extract<ReturnType<typeof readShape<typeof partShape>>, { ok: true }>["value"];

export interface ManufacturingReceipt {
  readonly version: 1;
  readonly design: string;
  readonly plan: string;
  readonly validator: string;
  readonly mode: "joined" | "detachable";
  readonly surfaceToleranceMm: number;
  readonly parts: readonly ReceiptPart[];
}

function readParts(given: readonly unknown[], detachable: boolean, tolerance: number) {
  if (given.length !== (detachable ? 2 : 1)) return undefined;
  const parts = new Map<string, ReceiptPart>();
  for (const item of given) {
    const read = readShape(item, partShape);
    if (!read.ok) return undefined;
    const part = read.value;
    if (parts.has(part.id) || detachable !== (part.opening !== null) || part.surfaceErrorMm > tolerance)
      return undefined;
    parts.set(part.id, part);
  }
  return [...parts.values()];
}

/** Structural validation only; the authoring validator checks the actual geometry. */
export function readManufacturingIndex(given: unknown): ManufacturingReceipt | undefined {
  const read = readShape(given, indexShape);
  if (!read.ok) return undefined;
  const { parts, ...header } = read.value;
  const checked = readParts(parts, header.mode === "detachable", header.surfaceToleranceMm);
  return checked && { ...header, parts: checked };
}
