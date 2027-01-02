import { withDraftParts } from "./draft-parts";
import type { Plate } from "./editor-document";
import { emptyPlan } from "./editor-plan";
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

export function editPartPlans(plate: Plate, removed: readonly PartRef[], copies: readonly PlanCopy[]) {
  const { plan, draftParts } = plate;
  if ((!plan?.settings.size && !draftParts) || (!removed.length && !copies.length)) return plate;
  const deleted = new Set(removed.map(partKey));
  const bySource = copyTargets(copies);
  function edit<T extends { readonly ref: PartRef }>(local: readonly T[]) {
    const added = local.flatMap((entry) => (bySource.get(partKey(entry.ref)) ?? []).map((ref) => ({ ...entry, ref })));
    const remaining = local.filter(({ ref }) => !deleted.has(partKey(ref)));
    return added.length || remaining.length !== local.length ? [...remaining, ...added] : local;
  }
  const updated = draftParts ? withDraftParts(plate, edit(draftParts)) : plate;
  if (!plan?.settings.size) return updated;
  const settings = new Map(plan.settings);
  let changed = false;
  for (const [key, profile] of settings) {
    const local = edit(profile.local);
    if (local !== profile.local) {
      settings.set(key, { ...profile, local });
      changed = true;
    }
  }
  return changed ? { ...updated, plan: { ...plan, settings } } : updated;
}

function emptyProfile({ distributionId, filaments }: BoundOverrides): BoundOverrides {
  return { distributionId, filaments: filaments.map(() => ({})), local: [], machine: {}, process: {} };
}

export function movePartPlans(source: Plate, destination: Plate, part: PartRef) {
  const draft = source.draftParts?.find(({ ref }) => samePart(ref, part));
  const target = new Map(destination.plan?.settings);
  let changed = false;
  for (const [key, profile] of source.plan?.settings ?? []) {
    const moving = profile.local.filter(({ ref }) => samePart(ref, part));
    if (!moving.length) continue;
    // A moved part brings its own overrides, not the source plate's global settings or active selection.
    const existing = target.get(key) ?? emptyProfile(profile);
    target.set(key, { ...existing, local: [...existing.local, ...moving] });
    changed = true;
  }
  if (!changed && !draft) return { source, destination };
  const updated = draft ? withDraftParts(destination, [...(destination.draftParts ?? []), draft]) : destination;
  return {
    source: editPartPlans(source, [part], []),
    destination: changed ? { ...updated, plan: { ...(destination.plan ?? emptyPlan), settings: target } } : updated,
  };
}
