import { textOf } from "@prism3d/shared/cad";
import { digestOf } from "@prism3d/shared/cad/result";
import {
  MAX_MESH_BYTES,
  type ManufacturingReceipt,
  type ReceiptPart,
  readManufacturingIndex,
} from "./manufacturing-index";

export const MANUFACTURING_INDEX = "manufacturing.json";
export const MAX_MANUFACTURING_INDEX_BYTES = 16 * 1024;
export const manufacturingMeshPath = (digest: string) => `manufacturing/${digest}`;

/** This comes from the caller, never from the same untrusted stored receipt. */
export interface ManufacturingExpectation
  extends Pick<ManufacturingReceipt, "design" | "plan" | "validator" | "surfaceToleranceMm"> {
  readonly outputs: ReadonlyMap<string, Pick<ReceiptPart, "recipe" | "sha256">>;
}

type Read = (path: string, maxBytes: number) => Promise<Uint8Array | undefined>;
const missing = { status: "missing" } as const;
const damaged = { status: "damaged" } as const;
const stale = { status: "stale" } as const;

function parse(bytes: Uint8Array) {
  if (bytes.byteLength > MAX_MANUFACTURING_INDEX_BYTES) return undefined;
  try {
    return readManufacturingIndex(JSON.parse(textOf(bytes) ?? ""));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function matches(receipt: ManufacturingReceipt, expected: ManufacturingExpectation) {
  const header = ["design", "plan", "validator", "surfaceToleranceMm"] as const;
  if (header.some((field) => receipt[field] !== expected[field])) return false;
  if (receipt.parts.length !== expected.outputs.size) return false;
  return receipt.parts.every(({ id, recipe, sha256 }) => {
    const output = expected.outputs.get(id);
    return output?.recipe === recipe && output.sha256 === sha256;
  });
}

function matchesBytes(part: ReceiptPart, bytes: Uint8Array | undefined): bytes is Uint8Array {
  return !!bytes && bytes.byteLength === part.bytes && digestOf(bytes) === part.sha256;
}

/** No geometry is returned until every expected output has been read and checked. */
export async function readManufacturingReceipt(expected: ManufacturingExpectation, read: Read) {
  const index = await read(MANUFACTURING_INDEX, MAX_MANUFACTURING_INDEX_BYTES);
  if (!index) return missing;
  const receipt = parse(index);
  if (!receipt) return damaged;
  if (!matches(receipt, expected)) return stale;
  const outputs = new Map<string, Uint8Array>();
  for (const part of receipt.parts) {
    const raw = await read(manufacturingMeshPath(part.sha256), MAX_MESH_BYTES);
    const bytes = raw && new Uint8Array(raw);
    if (!matchesBytes(part, bytes)) return damaged;
    outputs.set(part.id, bytes);
  }
  return { status: "consistent", receipt, outputs } as const;
}

/** Build the index and files as a unit. The caller must supply a checked receipt and current expectation. */
export function manufacturingParts(
  expected: ManufacturingExpectation,
  checked: ManufacturingReceipt,
  outputs: ReadonlyMap<string, Uint8Array>,
) {
  const receipt = readManufacturingIndex(checked);
  if (!receipt || !matches(receipt, expected) || outputs.size !== receipt.parts.length) return undefined;
  const files = new Map<string, Uint8Array>();
  for (const part of receipt.parts) {
    const output = outputs.get(part.id);
    const bytes = output && new Uint8Array(output);
    if (!matchesBytes(part, bytes)) return undefined;
    files.set(manufacturingMeshPath(part.sha256), bytes);
  }
  const index = new TextEncoder().encode(`${JSON.stringify(receipt)}\n`);
  files.set(MANUFACTURING_INDEX, index);
  return files;
}
