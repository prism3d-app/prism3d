import type { SavedRevision } from "@prism3d/shared/library";
import type { BrowserSelection } from "@prism3d/shared/runtime";
import type { ValidationVolume } from "../physical-target/reference-volume";
import { newId } from "../server/wire";
import type { EditorDocument, EditorPlateId } from "./editor-document";
import { emptyPlan, selectionKey } from "./editor-plan";
import type { ProcessEdit, ProcessProjection } from "./editor-process";
import type { ProfileEdit } from "./editor-profile";
import {
  type Input,
  type Issue,
  inputAnswer,
  type Limits,
  type Overrides,
  type PlateEdits,
  type Projection,
} from "./plate-input";
import { knownProfile, native } from "./profile-namespace";

/** A host reference to an exact SDK selection (protocol, distribution, build, target, format and profile pins). */
export type Selection = BrowserSelection;

interface Refusal {
  readonly status: "refused";
  readonly reason: Issue | "selection" | "settings" | "invalid-profile" | "stale" | "timeout";
  readonly at?: string;
}

/** Local validation only. The host must use the SDK to check native keys, dependencies and exact pins.
 * It returns its checked recipe and captured inputs, not a running engine or permission to start one. */
interface Adapter<T> {
  readonly selection: Selection;
  readonly volume?: ValidationVolume | null;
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

function refused(reason: Refusal["reason"]): Refusal {
  return { status: "refused", reason };
}

/** Plan operations share document history; only a live preparation belongs here. */
export class PlatePlans {
  readonly #pending = new Map<EditorPlateId, AbortController>();
  readonly #source: SavedRevision | { readonly device: string };

  constructor(
    source: SavedRevision | undefined,
    private readonly document: EditorDocument,
    private readonly capture: (
      plate: EditorPlateId,
      plan: Projection,
      signal: AbortSignal,
      volume?: ValidationVolume | null,
    ) => Promise<unknown>,
  ) {
    this.#source = Object.freeze(source ? { ...source } : { device: newId() });
  }

  read(plate: EditorPlateId) {
    const entry = this.document.read(plate);
    if (!entry) return;
    const plan = entry.plan ?? emptyPlan;
    const { selection, edits } = plan;
    const revision = this.document.revisions.slice(plate);
    const overrides = selection && native(plan, selection, entry.sourceNumber, this.document.plainSource);
    return structuredClone({ revision, selection, edits, overrides });
  }

  namespace(plate: EditorPlateId, selection: Selection) {
    const entry = this.document.read(plate);
    if (!entry) return;
    const key = selectionKey(selection);
    const known = knownProfile(entry, key);
    const globalKnown = this.document.globalKnown(key);
    const global = this.document.globalProcess(key);
    const overrides = native(entry.plan ?? emptyPlan, selection, entry.sourceNumber, this.document.plainSource);
    return structuredClone({ known, globalKnown, global, overrides });
  }

  changed(plate: EditorPlateId) {
    return !!this.document.read(plate)?.plan;
  }

  /** Covers work before preparation and refusals that have no prepared result. */
  untilEdited(plate: EditorPlateId) {
    return this.document.untilEdited(plate);
  }

  select(plate: EditorPlateId, selection: Selection) {
    return this.document.command({ type: "select", plate, selection });
  }

  edit(plate: EditorPlateId, edits: PlateEdits) {
    return this.document.command({ type: "edit", plate, edits });
  }

  configure(plate: EditorPlateId, selection: Selection, overrides: Overrides) {
    return this.document.command({ type: "configure", plate, selection, overrides });
  }

  /** Keep explicit scopes separate: a read-modify-configure cycle must not pin inherited values. */
  process(plate: EditorPlateId) {
    const plan = this.document.read(plate)?.plan;
    if (!plan?.selection) return;
    const key = selectionKey(plan.selection);
    return structuredClone({ global: this.document.globalProcess(key), plate: plan.settings.get(key)?.process ?? {} });
  }

  stageProcess(edit: ProcessEdit) {
    const staged = this.document.stageSettings(edit);
    return typeof staged === "function" ? staged : undefined;
  }

  stageProfile(edit: ProfileEdit) {
    return this.document.stageSettings(edit);
  }

  #candidate(plate: EditorPlateId, adapter: Adapter<unknown>, projection?: ProcessProjection) {
    const untilEdited = this.untilEdited(plate);
    if (!untilEdited) return refused("selection");
    const entry = this.document.read(plate);
    const plan = projection?.plan ?? entry?.plan;
    if (!entry || !plan?.selection || selectionKey(plan.selection) !== selectionKey(adapter.selection))
      return refused("selection");
    if (plan.selection.slots !== plan.edits.materials.length) return refused("material");
    const base = projection?.plate === null ? emptyPlan : plan;
    const explicit = native(base, plan.selection, entry.sourceNumber, this.document.plainSource, projection?.local);
    const global = projection?.global ?? this.document.globalProcess(selectionKey(plan.selection));
    const plateEdits = projection?.plate ?? explicit.process;
    const overrides = { ...explicit, process: { ...global, ...plateEdits } };
    const at = unsupported(overrides, adapter.settings);
    if (at) return { ...refused("settings"), at };
    return {
      status: "selected" as const,
      selection: plan.selection,
      revision: this.document.revisions.slice(plate),
      edits: plan.edits,
      plateEdits,
      overrides,
      untilEdited,
    };
  }

  #begin(plate: EditorPlateId, untilEdited: AbortSignal, use: "inspect" | "slice") {
    if (use === "inspect") {
      // An equal plate override changes the displayed source but not the recipe.
      const plan = this.document.read(plate)?.plan;
      const current = () => !untilEdited.aborted && plan === this.document.read(plate)?.plan;
      return { signal: untilEdited, current };
    }
    const operation = new AbortController();
    const signal = AbortSignal.any([operation.signal, untilEdited]);
    const current = () => !signal.aborted && this.document.read(plate) !== undefined;
    this.#pending.get(plate)?.abort();
    this.#pending.set(plate, operation);
    signal.addEventListener(
      "abort",
      () => {
        if (this.#pending.get(plate) === operation) this.#pending.delete(plate);
      },
      { once: true },
    );
    return { signal, current };
  }

  async prepare<T>(plate: EditorPlateId, adapter: Adapter<T>, cancel?: AbortSignal) {
    return this.#validate(plate, adapter, "slice", cancel);
  }

  /** Inspect the same snapshot without superseding a running job or a retained result. */
  async inspect<T>(plate: EditorPlateId, adapter: Adapter<T>, cancel: AbortSignal, projection?: ProcessProjection) {
    return this.#validate(plate, adapter, "inspect", cancel, projection);
  }

  async #validate<T>(
    plate: EditorPlateId,
    adapter: Adapter<T>,
    use: "inspect" | "slice",
    cancel?: AbortSignal,
    projection?: ProcessProjection,
  ) {
    const candidate = this.#candidate(plate, adapter, projection);
    if (candidate.status === "refused") return candidate;
    const { selection, revision, edits, overrides, untilEdited } = candidate;
    const request = { limits: adapter.limits, edits, local: Object.keys(overrides.local) };
    const { signal, current } = this.#begin(plate, untilEdited, use);
    try {
      const input = await this.#input(plate, request, signal, cancel, adapter.volume);
      if (!current()) return refused("stale");
      if (typeof input === "string") return refused(input);
      const result = await adapter.validate(input, structuredClone(overrides), signal);
      if (!current()) return refused("stale");
      if (result.status === "refused") return result;
      return Object.freeze({
        status: "ready" as const,
        plate,
        source: this.#source,
        revision,
        selection: Object.freeze({ ...selection }),
        plateEdits: structuredClone(candidate.plateEdits),
        checked: result.checked,
        current,
        signal,
      });
    } catch {
      return refused(current() ? "unavailable" : "stale");
    }
  }

  async #input(
    plate: EditorPlateId,
    request: Projection,
    revision: AbortSignal,
    cancel?: AbortSignal,
    volume?: ValidationVolume | null,
  ) {
    const signal = cancel ? AbortSignal.any([revision, cancel]) : revision;
    const input = await this.capture(plate, request, signal, volume);
    return cancel?.aborted || input === "stale" ? "stale" : inputAnswer(input);
  }

  close() {
    for (const operation of this.#pending.values()) operation.abort();
    this.#pending.clear();
  }
}
