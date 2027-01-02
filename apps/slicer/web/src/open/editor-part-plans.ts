import { withDraftParts } from "./draft-parts";
import type { Plate } from "./editor-document";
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

function membershipEdit(removed: readonly PartRef[], copies: readonly PlanCopy[]) {
  const deleted = new Set(removed.map(partKey));
  const bySource = copyTargets(copies);
  return function edit<T extends { readonly ref: PartRef }>(local: readonly T[]) {
    const added = local.flatMap((entry) => (bySource.get(partKey(entry.ref)) ?? []).map((ref) => ({ ...entry, ref })));
    const remaining = local.filter(({ ref }) => !deleted.has(partKey(ref)));
    return added.length || remaining.length !== local.length ? [...remaining, ...added] : local;
  };
}

function editProfiles(plan: Plan, edit: ReturnType<typeof membershipEdit>) {
  const settings = new Map(plan.settings);
  let changed = false;
  for (const [key, profile] of settings) {
    const local = edit(profile.local);
    if (local !== profile.local) {
      settings.set(key, { ...profile, local });
      changed = true;
    }
  }
  return changed ? { ...plan, settings } : plan;
}

function editDefaults(plate: Plate, edit: ReturnType<typeof membershipEdit>) {
  const { draftParts, filaments } = plate;
  const updated = draftParts ? withDraftParts(plate, edit(draftParts)) : plate;
  if (!filaments) return updated;
  const remaining = edit(filaments);
  const { filaments: previous, ...base } = updated;
  return remaining.length ? { ...base, filaments: remaining } : base;
}

export function editPartPlans(plate: Plate, removed: readonly PartRef[], copies: readonly PlanCopy[]) {
  const { plan, draftParts, filaments } = plate;
  if (!removed.length && !copies.length) return plate;
  if (!plan?.settings.size && !draftParts && !filaments) return plate;
  const edit = membershipEdit(removed, copies);
  const updated = editDefaults(plate, edit);
  const next = plan?.settings.size ? editProfiles(plan, edit) : plan;
  return next === plan ? updated : { ...updated, plan: next };
}

function emptyProfile({ distributionId, filaments }: BoundOverrides): BoundOverrides {
  return { distributionId, filaments: filaments.map(() => ({})), local: [], machine: {}, process: {} };
}

function moveDefaults(source: Plate, destination: Plate, part: PartRef) {
  const draft = source.draftParts?.find(({ ref }) => samePart(ref, part));
  const filament = source.filaments?.find(({ ref }) => samePart(ref, part));
  const moved = filament ? { ...destination, filaments: [...(destination.filaments ?? []), filament] } : destination;
  return draft ? withDraftParts(moved, [...(moved.draftParts ?? []), draft]) : moved;
}

export function movePartPlans(source: Plate, destination: Plate, part: PartRef) {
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
  const updated = moveDefaults(source, destination, part);
  if (!changed && updated === destination) return { source, destination };
  return {
    source: editPartPlans(source, [part], []),
    destination: changed ? { ...updated, plan: { ...(destination.plan ?? emptyPlan), settings: target } } : updated,
  };
}
