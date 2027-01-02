import type { EngineChoices } from "../availability/preferences";
import { resolveLocalGrant } from "../local/jobs";
import { describeLocal } from "../local/plate";
import type { EditorPlateId } from "../open/editor-document";
import { selectionKey } from "../open/editor-plan";
import { canEditLibrary } from "../open/library-editing";
import type { OpenModel } from "../open/open-model";
import type { PartRef } from "../open/part-membership";
import { partKey } from "../open/part-placements";
import type { PlateEdits, SupportSlots } from "../open/plate-input";
import type { Item } from "../open/worker-side";
import type { ProfileOffer } from "../profiles/offers";
import { qualified } from "../profiles/routing";

interface MaterialSlot {
  readonly name: string;
  readonly color: string | null;
  readonly tools: readonly number[];
  readonly usedBy: readonly string[];
}

type Routes = readonly (number | null)[];
export interface MaterialEditor {
  readonly plateNumber: number;
  readonly slots: readonly MaterialSlot[];
  readonly routes: Routes;
  readonly supports: SupportSlots | null;
  readonly current: () => boolean;
  save(routes: Routes, supports: SupportSlots | null): Promise<string | null>;
  assign(ref: PartRef, slot: number): Promise<string | null>;
}

export interface MaterialTarget {
  readonly plate: EditorPlateId;
  readonly choices: Extract<EngineChoices, { status: "ready" }>;
  readonly offer: ProfileOffer;
}

const stale = "The plate or available engine changed. Reopen material routing.";
const invalid = "Choose a compatible tool for this filament.";

export function materialAccess(model: OpenModel, { plate, choices, offer }: MaterialTarget) {
  const access = resolveLocalGrant(model, plate, choices);
  if (access.status !== "ready" || !offer.routing || !canEditLibrary(model)) return;
  if (!qualified(offer.routing, access.grant.engine)) return;
  return access;
}

function usage(rows: readonly Item[], model: OpenModel, plate: EditorPlateId) {
  const uses = new Map<number, string[]>();
  const assignments = new Map<string, number>();
  function add(slot: number, name: string) {
    const names = uses.get(slot) ?? [];
    names.push(name);
    uses.set(slot, names);
  }
  for (const row of rows) {
    if (!row.ref || !row.printable) continue;
    const name = row.name || `Part ${row.index + 1}`;
    const slot = model.plans.assigned(plate, row.ref) ?? row.filament ?? 0;
    assignments.set(partKey(row.ref), slot);
    add(slot, name);
    for (const face of row.paintedFilaments ?? []) add(face, `${name} · Painted faces`);
  }
  return { uses, assignments };
}

function supportEdits(supports: SupportSlots | null) {
  if (!supports || (supports.body === null && supports.contact === null)) return {};
  return { supports };
}

function routed(before: PlateEdits, slots: readonly MaterialSlot[], routes: Routes, supports: SupportSlots | null) {
  if (routes.length !== slots.length) return;
  const materials: number[] = [];
  const unassigned: number[] = [];
  for (const [i, route] of routes.entries()) {
    const tool = route ?? before.materials[i];
    if (tool === undefined || !slots[i]?.tools.includes(tool)) return;
    if (route === null) unassigned.push(i);
    materials.push(tool);
  }
  return {
    materials,
    layerHeights: before.layerHeights,
    ...(unassigned.length && { unassigned }),
    ...supportEdits(supports),
  };
}

function edit(model: OpenModel, target: MaterialTarget, rows: readonly Item[], current: () => boolean) {
  const { plate, offer } = target;
  const { routing } = offer;
  const before = model.plans.read(plate)?.edits;
  const plateNumber = model.plates.find((p) => p.id === plate)?.number;
  if (!before || !routing || !plateNumber || before.materials.length !== routing.slots.length) return;
  const { uses, assignments } = usage(rows, model, plate);
  const slots = routing.slots.map(({ tools, color }, i) => ({
    tools,
    color: color ?? null,
    usedBy: uses.get(i) ?? [],
    name: offer.native.profiles.filaments[i]?.id ?? `Filament ${i + 1}`,
  }));
  const routes = before.materials.map((tool, i) => (before.unassigned?.includes(i) ? null : tool));
  const supports = routing.supports ? (before.supports ?? { body: null, contact: null }) : null;
  const editor: MaterialEditor = {
    plateNumber,
    slots,
    routes,
    supports,
    current,
    async save(next, choices) {
      if (!current()) return stale;
      if (!!choices !== !!supports) return invalid;
      const edits = routed(before, slots, next, choices);
      if (!edits) return invalid;
      if (JSON.stringify(edits) === JSON.stringify(before)) return null;
      return model.plans.edit(plate, edits) ? null : invalid;
    },
    async assign(ref, slot) {
      if (!current() || !assignments.has(partKey(ref))) return stale;
      const tool = routes[slot];
      if (tool == null || !slots[slot]?.tools.includes(tool)) return invalid;
      if (slot === assignments.get(partKey(ref))) return null;
      return model.command({ type: "assign-filament", plate, ref, slot }) ? null : stale;
    },
  };
  return { editor, assignments };
}

async function allParts(model: OpenModel, plate: EditorPlateId, count: number, current: () => boolean) {
  const rows: Item[] = [];
  while (rows.length < count) {
    if (!current()) return;
    const page = await model.items(plate, rows.length);
    if (!page?.length) return;
    rows.push(...page);
  }
  return rows;
}

/** Read all uses, not just the visible page, without loading an engine package. */
export async function openMaterials(model: OpenModel, target: MaterialTarget, active: () => boolean) {
  const { plate, offer } = target;
  const access = materialAccess(model, target);
  const count = model.plates.find((p) => p.id === plate)?.items;
  if (!access || count === undefined) return;
  const stamp = model.editStamp;
  const { grant } = access;
  const current = () =>
    active() &&
    stamp === model.editStamp &&
    !access.lifetime.aborted &&
    materialAccess(model, target)?.grant.lifetime === grant.lifetime;
  const exact = await describeLocal(grant.engine);
  if (exact.status !== "ready" || selectionKey(exact.selection) !== selectionKey(offer.selection)) return;
  const rows = await allParts(model, plate, count, current);
  if (rows && current()) return edit(model, target, rows, current);
  return undefined;
}
