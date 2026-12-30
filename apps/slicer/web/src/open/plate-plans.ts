import type { SavedRevision } from "@prism3d/shared/library";
import { newId } from "../server/wire";
import {
  CONTROL_BYTES,
  type Input,
  type Issue,
  inputAnswer,
  type Limits,
  type Overrides,
  type PlateEdits,
  type Projection,
  validEdits,
} from "./plate-input";

/** A host reference to an exact SDK selection (protocol, distribution, build, target, format and profile pins). */
export interface Selection {
  readonly distributionId: string;
  readonly key: string;
  readonly slots: number;
}

interface Plan {
  readonly revision: number;
  readonly selection: Selection | null;
  readonly edits: PlateEdits;
  readonly settings: ReadonlyMap<string, Overrides>;
}

interface Refusal {
  readonly status: "refused";
  readonly reason: Issue | "selection" | "settings" | "invalid-profile" | "stale" | "timeout";
  readonly at?: string;
}

/** Local validation only. The host must use the SDK to check native keys, dependencies and exact pins.
 * It returns its checked recipe and captured inputs, not a running engine or permission to start one. */
interface Adapter<T> {
  readonly selection: Selection;
  readonly limits: Limits;
  readonly settings: readonly { readonly scope: "machine" | "process" | "filament"; readonly key: string }[];
  validate(input: Input, overrides: Overrides, signal: AbortSignal): Promise<{ status: "ready"; checked: T } | Refusal>;
}

// Imitating native profile resolution here would give the editor and SDK different precedence rules.
// Check only declared keys and scopes; let SDK validation decide types, ranges and dependencies.
function unsupported(overrides: Overrides, settings: Adapter<unknown>["settings"]) {
  const allowed = new Set(settings.map(({ scope, key }) => `${scope}.${key}`));
  const unknown = (scope: string, values: Overrides["process"]) =>
    Object.keys(values).find((name) => !allowed.has(`${scope}.${name}`));
  for (const scope of ["machine", "process"] as const) {
    const name = unknown(scope, overrides[scope]);
    if (name !== undefined) return `${scope}.${name}`;
  }
  for (const [slot, values] of overrides.filaments.entries()) {
    const name = unknown("filament", values);
    if (name !== undefined) return `filaments.${slot}.${name}`;
  }
  for (const [id, values] of Object.entries(overrides.local)) {
    const name = unknown("process", values);
    if (name !== undefined) return `${id}.${name}`;
  }
  return undefined;
}

function key({ distributionId, key, slots }: Selection) {
  return JSON.stringify([distributionId, key, slots]);
}

function native(plan: Plan, selection: Selection): Overrides {
  return (
    plan.settings.get(key(selection)) ?? {
      distributionId: selection.distributionId,
      machine: {},
      process: {},
      local: {},
      filaments: Array.from({ length: selection.slots }, () => ({})),
    }
  );
}

function refused(reason: Refusal["reason"]): Refusal {
  return { status: "refused", reason };
}

const empty: Plan = {
  revision: 0,
  selection: null,
  edits: { materials: [0], layerHeights: [] },
  settings: new Map(),
};

/** Job choices live with the open model, not the page or the user's preferences.
 * Geometry, paint and foreign settings stay in the worker. A switch never rewrites them. */
export class PlatePlans {
  readonly #plans = new Map<number, Plan>();
  readonly #pending = new Map<number, AbortController>();
  readonly #revisions = new Map<number, AbortController>();
  readonly #source: SavedRevision | { readonly device: string };
  invalidateServer: ((plate: number) => void) | undefined;

  constructor(
    source: SavedRevision | undefined,
    private readonly available: (plate: number) => boolean,
    private readonly capture: (plate: number, plan: Projection) => Promise<unknown>,
  ) {
    this.#source = Object.freeze(source ? { ...source } : { device: newId() });
  }

  read(plate: number) {
    if (!this.available(plate)) return;
    const plan = this.#plans.get(plate) ?? empty;
    const { revision, selection, edits } = plan;
    return structuredClone({ revision, selection, edits, overrides: selection && native(plan, selection) });
  }

  changed(plate: number) {
    return this.#plans.has(plate);
  }

  /** Covers work before preparation and refusals that have no prepared result. */
  untilEdited(plate: number) {
    if (!this.available(plate)) return;
    const revision = this.#revisions.get(plate) ?? new AbortController();
    this.#revisions.set(plate, revision);
    return revision.signal;
  }

  #replace(plate: number, plan: Plan) {
    if (!this.available(plate)) return false;
    this.#plans.set(plate, { ...plan, revision: plan.revision + 1 });
    const previous = this.#revisions.get(plate);
    this.#revisions.delete(plate);
    this.#pending.get(plate)?.abort();
    previous?.abort();
    this.invalidateServer?.(plate);
    return true;
  }

  select(plate: number, selection: Selection) {
    if (
      !selection.distributionId ||
      !selection.key ||
      !Number.isInteger(selection.slots) ||
      selection.slots < 1 ||
      selection.slots > 256
    )
      return false;
    const previous = this.#plans.get(plate) ?? empty;
    return this.#replace(plate, { ...previous, selection: { ...selection } });
  }

  edit(plate: number, edits: PlateEdits) {
    if (!validEdits(edits) || JSON.stringify(edits).length > CONTROL_BYTES) return false;
    const previous = this.#plans.get(plate) ?? empty;
    return this.#replace(plate, { ...previous, edits: structuredClone(edits) });
  }

  configure(plate: number, selection: Selection, overrides: Overrides) {
    const plan = this.#plans.get(plate);
    if (!plan?.selection || key(plan.selection) !== key(selection)) return false;
    if (overrides.distributionId !== selection.distributionId || overrides.filaments.length !== selection.slots)
      return false;
    if (JSON.stringify(overrides).length > CONTROL_BYTES) return false;
    const settings = new Map(plan.settings);
    settings.set(key(selection), structuredClone(overrides));
    return this.#replace(plate, { ...plan, settings });
  }

  #candidate(plate: number, adapter: Adapter<unknown>) {
    const plan = this.#plans.get(plate);
    if (!plan?.selection || !this.available(plate) || key(plan.selection) !== key(adapter.selection))
      return refused("selection");
    if (plan.selection.slots !== plan.edits.materials.length) return refused("material");
    const overrides = native(plan, plan.selection);
    const at = unsupported(overrides, adapter.settings);
    if (at) return { ...refused("settings"), at };
    return {
      status: "selected" as const,
      selection: plan.selection,
      revision: plan.revision,
      edits: plan.edits,
      overrides,
    };
  }

  async prepare<T>(plate: number, adapter: Adapter<T>) {
    const candidate = this.#candidate(plate, adapter);
    if (candidate.status === "refused") return candidate;
    const { selection, revision, edits, overrides } = candidate;
    const request = { limits: adapter.limits, edits, local: Object.keys(overrides.local) };
    const operation = new AbortController();
    const current = () => this.available(plate) && !operation.signal.aborted;
    this.#pending.get(plate)?.abort();
    this.#pending.set(plate, operation);
    try {
      const input = inputAnswer(await this.capture(plate, request));
      if (!current()) return refused("stale");
      if (typeof input === "string") return refused(input);
      const result = await adapter.validate(input, structuredClone(overrides), operation.signal);
      if (!current()) return refused("stale");
      if (result.status === "refused") return result;
      return Object.freeze({
        status: "ready" as const,
        plate,
        source: this.#source,
        revision,
        selection: Object.freeze({ ...selection }),
        checked: result.checked,
        current,
        signal: operation.signal,
      });
    } catch {
      return refused(current() ? "unavailable" : "stale");
    }
  }

  close() {
    for (const operation of this.#pending.values()) operation.abort();
    for (const revision of this.#revisions.values()) revision.abort();
    this.#revisions.clear();
    this.#pending.clear();
    this.#plans.clear();
    this.invalidateServer = undefined;
  }
}
