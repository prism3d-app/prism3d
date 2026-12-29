import type { StepImport } from "../engine/engine";

/** Why a step made nothing. */
export type Failure =
  /** An earlier step it needs failed. */
  | { readonly reason: "source"; readonly step: string }
  /** What this field points at is gone, or could be several things. The person picks again. */
  | { readonly reason: "missing" | "ambiguous"; readonly field: string }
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
