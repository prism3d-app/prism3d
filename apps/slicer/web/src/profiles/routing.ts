import type { BrowserSelection } from "@prism3d/shared/runtime";
import type { EngineDescription } from "@prism3d/slicer-sdk/protocol";
import { selectionKey } from "../open/editor-plan";
import type { PlateEdits } from "../open/plate-input";
import type { ProfileOffer } from "./offers";

/** Native support choices are one-based. Zero means let the selected profile choose. */
interface SupportKeys {
  readonly enabled: string;
  readonly body: string;
  readonly contact: string;
}

export interface Routing {
  readonly slots: readonly { readonly tools: readonly number[]; readonly color?: string }[];
  readonly supports?: SupportKeys;
}

export interface SupportProjection {
  readonly keys: SupportKeys;
  readonly edits: PlateEdits;
}

function supportRules(engine: EngineDescription, keys: SupportKeys) {
  const rule = (key: string) => engine.settings.find((item) => item.scope === "process" && item.key === key);
  if (rule(keys.enabled)?.type !== "boolean" || keys.body === keys.contact) return false;
  return [keys.body, keys.contact].every((key) => {
    const field = rule(key);
    return (
      field?.type === "number" &&
      field.unit === "slot" &&
      field.min <= 1 &&
      field.max >= engine.selection.profiles.filaments.length
    );
  });
}

export function qualified(routing: Routing, engine: EngineDescription) {
  if (!engine.features.includes("multiMaterial") || routing.slots.length !== engine.selection.profiles.filaments.length)
    return false;
  if (routing.supports && !supportRules(engine, routing.supports)) return false;
  return routing.slots.every(
    ({ tools }) =>
      tools.length && tools.every((tool) => Number.isSafeInteger(tool) && tool >= 0 && tool < engine.tools),
  );
}

function compatible(routing: Routing, edits: PlateEdits, engine: EngineDescription | undefined) {
  if (!engine || !qualified(routing, engine)) return false;
  return edits.materials.every((tool, index) => routing.slots[index]?.tools.includes(tool));
}

/** Trusted release data, never part of a saved document. */
export class RouteCatalog {
  readonly #entries = new Map<string, Routing>();

  load(offers: readonly ProfileOffer[]) {
    this.#entries.clear();
    for (const { selection, routing } of offers) {
      if (routing) this.#entries.set(selectionKey(selection), routing);
    }
  }

  projection(selection: BrowserSelection, edits: PlateEdits, engine: EngineDescription | undefined) {
    const routing = this.#entries.get(selectionKey(selection));
    if (!routing) return edits.supports || edits.unassigned ? "material" : undefined;
    if (!compatible(routing, edits, engine)) return "material";
    const keys = routing.supports;
    if (keys) return { keys, edits };
    return edits.supports ? "material" : undefined;
  }
}
