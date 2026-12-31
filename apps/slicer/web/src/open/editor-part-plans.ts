import { emptyPlan, type Plan } from "./editor-plan";
import type { PartRef } from "./part-membership";
import { partKey, samePart } from "./part-placements";
import type { BoundOverrides } from "./part-plan";

export interface PlanCopy {
  readonly from: PartRef;
  readonly to: PartRef;
}

function copyTargets(copies: readonly PlanCopy[]) {
  const targets = new Map<string, PartRef[]>();
  for (const { from, to } of copies) {
    const key = partKey(from);
    const entries = targets.get(key);
    if (entries) entries.push(to);
    else targets.set(key, [to]);
  }
  return targets;
}

export function editPartPlans(plan: Plan | null, removed: readonly PartRef[], copies: readonly PlanCopy[]) {
  if (!plan?.settings.size || (!removed.length && !copies.length)) return plan;
  const deleted = new Set(removed.map(partKey));
  const bySource = copyTargets(copies);
  const settings = new Map(plan.settings);
  let changed = false;
  for (const [key, profile] of settings) {
    const added = profile.local.flatMap((entry) =>
      (bySource.get(partKey(entry.ref)) ?? []).map((ref) => ({ ...entry, ref })),
    );
    const remaining = profile.local.filter(({ ref }) => !deleted.has(partKey(ref)));
    if (added.length || remaining.length !== profile.local.length) {
      settings.set(key, { ...profile, local: [...remaining, ...added] });
      changed = true;
    }
  }
  return changed ? { ...plan, settings } : plan;
}

function emptyProfile({ distributionId, filaments }: BoundOverrides): BoundOverrides {
  return { distributionId, filaments: filaments.map(() => ({})), local: [], machine: {}, process: {} };
}

export function movePartPlans(source: Plan | null, destination: Plan | null, part: PartRef) {
  const target = new Map(destination?.settings);
  let changed = false;
  for (const [key, profile] of source?.settings ?? []) {
    const moving = profile.local.filter(({ ref }) => samePart(ref, part));
    if (!moving.length) continue;
    // A moved part brings its own overrides, not the source plate's global settings or active selection.
    const existing = target.get(key) ?? emptyProfile(profile);
    target.set(key, { ...existing, local: [...existing.local, ...moving] });
    changed = true;
  }
  if (!changed) return { source, destination };
  return {
    source: editPartPlans(source, [part], []),
    destination: { ...(destination ?? emptyPlan), settings: target },
  };
}
