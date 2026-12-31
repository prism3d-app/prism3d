import { ArchiveError } from "@prism3d/shared/archive";
import type { SavedPlan } from "../import/saved-plan";
import type { Plan } from "./editor-plan";
import { partKey } from "./part-placements";
import { type BoundOverrides, objectId, type PartSetting, volumeId } from "./part-plan";

export interface SavedTarget {
  readonly item: number;
  readonly printable: boolean;
  readonly leaves: number;
}

export type LocalPlanBudget = { remaining: number };

function savedId(target: SavedTarget | undefined, volume: PartSetting["volume"]) {
  if (!target?.printable) return;
  if (!volume) return objectId(target.item);
  // Compatible Core output has exactly one full-mesh volume per leaf, starting at face zero.
  if (volume.part < target.leaves && volume.first === 0) return volumeId(target.item, volume.part, 0);
  return undefined;
}

function localSettings(
  settings: BoundOverrides["local"],
  targets: ReadonlyMap<string, SavedTarget>,
  budget: LocalPlanBudget,
) {
  const values = new Map<string, (typeof settings)[number]["values"]>();
  for (const { ref, volume, values: properties } of settings) {
    const id = savedId(targets.get(partKey(ref)), volume);
    if (!id || values.has(id)) return;
    budget.remaining -= JSON.stringify(properties).length + id.length;
    if (budget.remaining < 0) throw new ArchiveError("too-large");
    values.set(id, properties);
  }
  return Object.fromEntries(values);
}

/** Materialize engine IDs only after the Core writer has allocated the new build items. */
export function savePlan(
  plan: Plan | null,
  targets: ReadonlyMap<string, SavedTarget>,
  budget: LocalPlanBudget,
): SavedPlan | null | undefined {
  if (!plan) return null;
  const settings: SavedPlan["settings"][number][] = [];
  for (const [key, { local, ...profile }] of plan.settings) {
    const rebound = localSettings(local, targets, budget);
    if (!rebound) return;
    settings.push([key, { ...profile, local: rebound }]);
  }
  return { ...plan, settings };
}
