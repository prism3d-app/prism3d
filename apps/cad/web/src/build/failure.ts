import { EngineFailure, type StepImport } from "../engine/engine";

/** Why a step made nothing. */
export type Failure =
  /** An earlier step it needs failed. */
  | { readonly reason: "source"; readonly step: string }
  /** What this field points at is gone, or could be several things. The person picks again. */
  | { readonly reason: "missing" | "ambiguous"; readonly field: string }
  /** A sketch's named face is not flat, or its saved seed cannot orient the sketch on it. */
  | { readonly reason: "sketch-plane"; readonly field: "input.face"; readonly problem: "not-planar" | "degenerate" }
  | {
      readonly reason: "extrude-end-face";
      readonly field: "input.endFace";
      readonly problem: "not-planar" | "not-parallel" | "not-ahead";
    }
  /** A projected edge is not a line or a circle on the sketch's plane, so the sketch has no exact curve for it. */
  | { readonly reason: "projection"; readonly field: string }
  /** The first cut operation can only keep one solid and must remove material. */
  | { readonly reason: "cut"; readonly outcome: "empty" | "split" | "no-material" }
  | { readonly reason: "attachment"; readonly problem: "missing" | Exclude<StepImport["status"], "ready"> }
  /** The shape cannot be made. The items are those at fault, when the engine knows. */
  | { readonly reason: "impossible"; readonly items: readonly string[] };

export class StepFailure extends Error {
  constructor(readonly failure: Failure) {
    super(failure.reason);
  }
}

/** An unexpected fault or a worker out of memory ends the build rather than failing one step. */
export function failureOf(error: unknown): Failure {
  if (error instanceof StepFailure) return error.failure;
  if (error instanceof EngineFailure && error.reason === "impossible")
    return { reason: "impossible", items: error.items };
  throw error;
}
