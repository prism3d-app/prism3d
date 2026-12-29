import { OcctError, OcctErrorCode, type OcctKernel, type ShapeHandle } from "occt-wasm";
import { unreadable } from "../archive";
import {
  InvalidSolid,
  STEP_LIMITS,
  type StepAssembly,
  type StepLimits,
  type StepVisitor,
  visitStepSolids,
} from "./step-assembly";
import { stepText } from "./step-text";
import { stepLengthUnits } from "./step-units";

export type { StepLimits } from "./step-assembly";

type StepFailure =
  | { readonly status: "capacity" | "damaged" | "unsafe" | "unreadable" }
  | { readonly status: "invalid-solid"; readonly name: string | null; readonly number: number };

export type StepSolidResult =
  | { readonly status: "ready"; readonly solids: readonly ShapeHandle[] }
  | { readonly status: Exclude<StepAssembly, "ready"> }
  | StepFailure;

export interface StepExchange {
  readonly source: Uint8Array<ArrayBuffer>;
  /** The exchange owns all temporary handles. */
  visitSolids(kernel: OcctKernel, visitor: StepVisitor): StepAssembly;
  /** Transfers the placed solids to the caller on success. */
  takeSolids(kernel: OcctKernel, inspect: StepVisitor["solid"]): StepSolidResult;
  /** OCCT transfers the geometry to millimetres and does not expose the source units through its binding. */
  lengthUnits(): readonly string[];
}

function takeStepSolids(
  kernel: OcctKernel,
  text: string,
  limits: StepLimits,
  inspect?: StepVisitor["solid"],
): StepSolidResult {
  const solids: ShapeHandle[] = [];
  const solid: StepVisitor["solid"] = (shape, name, number) =>
    kernel.isValid(shape) && (inspect?.(shape, name, number) ?? true);
  try {
    const status = visitStepSolids(kernel, text, limits, { solid }, solids);
    return status === "ready" ? { status, solids } : { status };
  } catch (error) {
    for (const solid of solids) kernel.release(solid);
    return failure(error);
  }
}

function failure(error: unknown): StepFailure {
  if (unreadable(error)) return { status: "unreadable" };
  if (error instanceof RangeError) return { status: "capacity" };
  if (error instanceof InvalidSolid) return { status: "invalid-solid", number: error.number, name: error.label };
  if (error instanceof OcctError) return { status: error.code === OcctErrorCode.OutOfMemory ? "capacity" : "damaged" };
  throw error;
}

function readSource(source: Uint8Array, limits: StepLimits): string | StepFailure {
  if (source.byteLength > (limits.bytes ?? STEP_LIMITS.bytes)) return { status: "capacity" };
  return stepText(source);
}

/** Replay from bytes in the worker. On success the caller owns every placed solid, in exchange traversal order. */
export function takeStepBodies(source: Uint8Array, kernel: OcctKernel, limits: StepLimits = {}): StepSolidResult {
  try {
    const text = readSource(source, limits);
    return typeof text === "string" ? takeStepSolids(kernel, text, limits) : text;
  } catch (error) {
    return failure(error);
  }
}

/** Check the input before starting a kernel. Keep the original bytes separate from the normalized exchange text. */
export async function readStepExchange<T>(
  file: Blob,
  limits: StepLimits,
  read: (file: StepExchange) => T | Promise<T>,
): Promise<T | StepFailure> {
  if (file.size > (limits.bytes ?? STEP_LIMITS.bytes)) return { status: "capacity" };
  try {
    const source = new Uint8Array(await file.arrayBuffer());
    const text = readSource(source, limits);
    if (typeof text !== "string") return text;
    return await read({
      source,
      visitSolids: (kernel, visitor) => visitStepSolids(kernel, text, limits, visitor),
      takeSolids: (kernel, inspect) => takeStepSolids(kernel, text, limits, inspect),
      lengthUnits: () => stepLengthUnits(text),
    });
  } catch (error) {
    return failure(error);
  }
}
