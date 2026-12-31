import type { ViewBody } from "@prism3d/shared/viewport";
import type { OpenDesign } from "../../open/open-design";
import type { compareDesignCandidate } from "../../operations/compare-design";

export type Comparison = Awaited<ReturnType<typeof compareDesignCandidate>>;
export type Report = Extract<ReturnType<Extract<Comparison, { ok: true }>["current"]>, { ok: true }>;
export type ComparisonRefusal = Pick<Extract<Comparison, { ok: false }>, "reason"> & { readonly reference?: string };

export interface BuildOption {
  readonly id: string;
  readonly title: string;
  readonly unavailable?: string;
}

export interface EngineChoices {
  readonly capability: string;
  readonly current: BuildOption;
  readonly options: readonly BuildOption[];
  readonly lifetime: AbortSignal;
}

/** An opt-in fixture capability. No default runtime provides this port or creates an engine grant. */
export interface EngineComparison {
  choices(design: OpenDesign): EngineChoices | undefined;
  compare(
    design: OpenDesign,
    choices: EngineChoices,
    build: BuildOption,
    signal: AbortSignal,
  ): Promise<{ readonly report: Comparison; readonly preview?: readonly ViewBody[] }>;
}
