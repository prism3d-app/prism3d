export const TOOLPATH_BYTES = 16 * 1024 * 1024;
export const TOOLPATH_LINE_BYTES = 64 * 1024;
export const TOOLPATH_LINES = 750_000;
export const TOOLPATH_SEGMENTS = 250_000;
export const TOOLPATH_LAYERS = 2_500;
export const TOOLPATH_AXIS_MM = 10_000;
// A separate optional overlay may use at most 700,000 bytes (six floats and one ordinal per segment).
export const TOOLPATH_TRAVEL_SEGMENTS = 25_000;

export const FILAMENT_IDS = [0, 1] as const;
export type FilamentId = (typeof FILAMENT_IDS)[number];

export const SPEED_SLOTS = [0, 1, 2, 3, 4] as const;
export type SpeedSlot = (typeof SPEED_SLOTS)[number];

export interface SpeedBand {
  readonly slot: SpeedSlot;
  /** Actual commanded-feed extremes in mm/s among deposits assigned to this swatch. */
  readonly low: number;
  readonly high: number;
}

export const PURPOSES = ["outer", "inner", "sparse", "solid", "top", "bottom", "support", "other"] as const;
export type Purpose = (typeof PURPOSES)[number];

const labels = new Map<string, Purpose>([
  ["outer wall", "outer"],
  ["external perimeter", "outer"],
  ["wall-outer", "outer"],
  ["inner wall", "inner"],
  ["perimeter", "inner"],
  ["wall-inner", "inner"],
  ["sparse infill", "sparse"],
  ["internal infill", "sparse"],
  ["fill", "sparse"],
  ["internal solid infill", "solid"],
  ["solid infill", "solid"],
  ["top surface", "top"],
  ["top solid infill", "top"],
  ["bottom surface", "bottom"],
  ["support", "support"],
  ["support interface", "support"],
  ["support material", "support"],
  ["support material interface", "support"],
]);

export function linePurpose(comment: string): Purpose | undefined {
  const match = /^\s*(?:TYPE|FEATURE)\s*:\s*(.*?)\s*$/i.exec(comment);
  return match ? (labels.get(match[1]?.toLowerCase() ?? "") ?? "other") : undefined;
}

export interface DrawLines {
  readonly purpose: Purpose;
  /** Present on every batch only when two filaments are reliably attributed. */
  readonly filament?: FilamentId;
  /** Present on every batch only when all deposits have reliable commanded feed. */
  readonly speedSlot?: SpeedSlot;
  /** Two XYZ positions per segment, in deposition order within the batch. */
  readonly points: Float32Array<ArrayBuffer>;
  /** Number of segments to draw at each layer, including earlier layers. */
  readonly ends: Uint32Array<ArrayBuffer>;
  /** One-based file order of each deposited move, across all purposes and layers. */
  readonly ordinals: Uint32Array<ArrayBuffer>;
}

export interface TravelLines {
  readonly points: Float32Array<ArrayBuffer>;
  /** Following deposited move on the same layer, in file order; several travel moves may share it. */
  readonly before: Uint32Array<ArrayBuffer>;
}

/** Null means no eligible travel; omission means an eligible run exceeded the budget. */
export type Travel = TravelLines | "omitted" | null;

export interface Toolpath {
  readonly heights: Float64Array<ArrayBuffer>;
  readonly lines: readonly DrawLines[];
  readonly travel: Travel;
  readonly speedBands: readonly SpeedBand[] | null;
}

export type ToolpathFailure =
  "toolpath-invalid" | "toolpath-unreadable" | "toolpath-unsupported" | "toolpath-empty" | "toolpath-large";
export type ToolpathResult =
  | { readonly status: "toolpath"; readonly path: Toolpath }
  | {
      [Status in ToolpathFailure]: { readonly status: Status };
    }[ToolpathFailure];

export function isToolpathFailure(value: unknown): value is ToolpathFailure {
  return (
    value === "toolpath-invalid" ||
    value === "toolpath-unreadable" ||
    value === "toolpath-unsupported" ||
    value === "toolpath-empty" ||
    value === "toolpath-large"
  );
}

export function isToolpathRefusal(value: {
  readonly status: string;
}): value is Extract<ToolpathResult, { status: ToolpathFailure }> {
  return isToolpathFailure(value.status);
}
