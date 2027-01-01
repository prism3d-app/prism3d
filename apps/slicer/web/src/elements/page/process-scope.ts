import type { Setting as Scalar } from "../../import/settings";
import type { PlacementControls } from "./placement-controls";
import { formatValue, type ProcessField, type Review, resolveField } from "./process-fields";

export type Selection = PlacementControls["summary"];
type Parent = "global" | "plate";

/** Bind rendering, editing, and reset to the same inspected target. */
export interface ProcessTarget {
  readonly scope: Parent | "part";
  readonly title: string;
  readonly fields: readonly ProcessField[];
  readonly values: Review["plate"];
  readonly parent?: Review["plate"];
  readonly hasRegionOverride?: (key: string) => boolean;
  readonly change: (key: string, value: Scalar | null) => ReturnType<Review["change"]>;
}

export function ownsValue(target: ProcessTarget, source: string | undefined) {
  return target.scope === "part" ? source === "object" || source === "part" : source === target.scope;
}

export function inherited(target: ProcessTarget, item: ProcessField) {
  if (!target.parent) return;
  const result = resolveField(target.parent, item);
  const label = target.scope === "part" ? "Plate" : "Global";
  return result.status === "ready" ? `${label}: ${formatValue(result.effective?.value)}` : `${label}: unavailable`;
}

export function partNotice(reason: string) {
  if (reason === "multiple") return "Select one part to edit its settings.";
  if (reason === "scope") return "This part can’t be addressed in the current plate. Saved settings are kept.";
  if (reason === "source-settings") return "A shared setting from the file can’t be changed for this part alone.";
  if (reason === "localSettings") return "This engine doesn’t support part settings. Saved overrides are kept.";
  return "No settings are verified for this part and profile. Saved overrides are kept.";
}

function partTarget(
  review: Review,
  fields: readonly ProcessField[],
  selection: Selection,
): ProcessTarget | string | undefined {
  if (!selection) return;
  if (!selection.part) return "multiple";
  const part = review.part(selection.part);
  if (part.status !== "ready") return part.reason;
  const keys = new Set(part.fields.map((field) => field.rule.key));
  const local = fields.filter(({ field }) => keys.has(field.rule.key));
  if (!local.length) return "unsupported";
  return {
    scope: "part",
    title: selection.selectionTitle,
    fields: local,
    values: part,
    parent: review.plate,
    hasRegionOverride: part.hasRegionOverride,
    change: part.change,
  };
}

function parentTarget(review: Review, fields: readonly ProcessField[], scope: Parent, title: string): ProcessTarget {
  return {
    scope,
    title,
    fields,
    values: review[scope],
    ...(scope === "plate" && { parent: review.global }),
    change: (key, value) => review.change(scope, key, value),
  };
}

export class ProcessScope {
  #parent: Parent = "global";
  #partKey: string | undefined;

  select(scope: ProcessTarget["scope"], selection: Selection) {
    if (scope !== "part") this.#parent = scope;
    this.#partKey = scope === "part" ? selection?.selectionKey : undefined;
  }

  /** A newly selected occurrence never inherits permission to edit the previous one. */
  sync(selection: Selection) {
    if (this.#partKey !== selection?.selectionKey) this.#partKey = undefined;
  }

  targets(review: Review, fields: readonly ProcessField[], number: number, selection: Selection) {
    const global = parentTarget(review, fields, "global", "Global");
    const plate = parentTarget(review, fields, "plate", `Plate ${number}`);
    const result = partTarget(review, fields, selection);
    const part = typeof result === "string" ? undefined : result;
    if (!part) this.#partKey = undefined;
    const parent = this.#parent === "global" ? global : plate;
    const active = this.#partKey && part ? part : parent;
    return { global, plate, part, active, notice: typeof result === "string" ? result : undefined };
  }
}
