import type { EngineDescription } from "@prism3d/slicer-sdk/protocol";
import type { RouteCatalog } from "../profiles/routing";
import type { EditorDocument, EditorPlateId, Plate } from "./editor-document";
import { emptyPlan, selectionKey } from "./editor-plan";
import type { ProcessProjection } from "./editor-process";
import { processPart } from "./part-plan";
import { type Limits, type SettingKey, unsupportedSetting } from "./plate-input";
import type { Selection } from "./plate-plans";
import { native } from "./profile-namespace";

function assignments(entry: Plate, plain: boolean) {
  if (!entry.filaments?.length) return {};
  return {
    assignments: Object.fromEntries(entry.filaments.map(({ ref, slot }) => [processPart(ref, plain).id, slot])),
  };
}

interface Target {
  readonly selection: Selection;
  readonly engine?: EngineDescription;
  readonly limits: Limits;
  readonly settings: readonly SettingKey[];
}

const unavailable = { status: "refused", reason: "selection" } as const;
const material = { status: "refused", reason: "material" } as const;

export function planCandidate(
  document: EditorDocument,
  routes: RouteCatalog,
  plate: EditorPlateId,
  adapter: Target,
  projection?: ProcessProjection,
) {
  const entry = document.read(plate);
  const plan = projection?.plan ?? entry?.plan;
  if (!entry || !plan?.selection) return unavailable;
  if (selectionKey(plan.selection) !== selectionKey(adapter.selection)) return unavailable;
  if (plan.selection.slots !== plan.edits.materials.length) return material;
  const supports = routes.projection(plan.selection, plan.edits, adapter.engine, !!entry.filaments);
  if (supports === "material") return material;
  const base = projection?.plate === null ? emptyPlan : plan;
  const explicit = native(base, plan.selection, entry.sourceNumber, document.plainSource, projection?.local);
  const global = projection?.global ?? document.globalProcess(selectionKey(plan.selection));
  const plateEdits = projection?.plate ?? explicit.process;
  const overrides = { ...explicit, process: { ...global, ...plateEdits } };
  const at = unsupportedSetting(overrides, adapter.settings);
  if (at) return { status: "refused", reason: "settings", at } as const;
  return {
    status: "selected" as const,
    selection: plan.selection,
    revision: document.revisions.slice(plate),
    request: {
      limits: adapter.limits,
      edits: plan.edits,
      local: Object.keys(overrides.local),
      ...assignments(entry, document.plainSource),
    },
    supports,
    plateEdits,
    overrides,
    untilEdited: document.revisions.untilEdited(plate),
  };
}
