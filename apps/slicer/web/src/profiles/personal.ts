import { isLabel, isRecord, isText, readShape } from "@prism3d/shared/cad/shape";
import type { BrowserRuntime, BrowserSelection } from "@prism3d/shared/runtime";
import { personalDraftAccess } from "../drafts/draft";
import type { EditorPlateId } from "../open/editor-document";
import { selectionKey } from "../open/editor-plan";
import { openedInSession } from "../open/model-reader";
import type { OpenModel } from "../open/open-model";
import type { Overrides } from "../open/plate-input";

export interface PersonalProfile {
  readonly name: string;
  readonly global: Overrides["process"];
}

type Reason = "name" | "duplicate" | "full" | "stale" | "unavailable" | "invalid";
type Save = { readonly status: "saved" } | { readonly status: "refused"; readonly reason: Reason };

const STORE = "process";
// Bound a full picker's worth of sparse deviations to 4 MiB of settings per person and install.
const MAX_PROFILES = 64;
const MAX_GLOBAL_BYTES = 64 * 1024;
// Match the identifier and slot limits of saved plate selections.
const MAX_TEXT = 4096;
const MAX_SLOTS = 256;

function ownerAccess(runtime: BrowserRuntime, cancel: AbortSignal) {
  const access = personalDraftAccess(runtime);
  const install = runtime.apiBase("slicer");
  if (!install || !access?.current() || cancel.aborted) return;
  const owner = JSON.stringify([install, access.profile]);
  return { owner, session: access.signal, signal: AbortSignal.any([access.signal, cancel]) };
}

function identifier(value: unknown) {
  return isText(value) && value.length <= MAX_TEXT && value.trim() !== "";
}

function baseKey(selection: BrowserSelection) {
  const { distributionId, key, slots } = selection;
  if (!identifier(distributionId) || !identifier(key) || !Number.isInteger(slots) || slots < 1 || slots > MAX_SLOTS)
    return;
  return selectionKey(selection);
}

function validSetting(key: string, setting: unknown) {
  if (!identifier(key) || Object.hasOwn(Object.prototype, key) || key === "prototype") return false;
  return isText(setting) || typeof setting === "boolean" || Number.isFinite(setting);
}

function validGlobal(value: unknown): value is PersonalProfile["global"] {
  if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
  let remaining = MAX_GLOBAL_BYTES;
  for (const [key, setting] of Object.entries(value)) {
    if (!validSetting(key, setting)) return false;
    // Reject oversized strings before encoding the complete JSON.
    remaining -= key.length + (isText(setting) ? setting.length : 0);
    if (remaining < 0) return false;
  }
  return new TextEncoder().encode(JSON.stringify(value)).length <= MAX_GLOBAL_BYTES;
}

const shape = { owner: isText, base: isText, id: isText, name: isLabel, global: validGlobal };

function profiles(rows: readonly unknown[], owner: string, base: string) {
  const found: PersonalProfile[] = [];
  for (const row of rows) {
    const parsed = readShape(row, shape);
    if (!parsed.ok) continue;
    const { value } = parsed;
    if (value.owner !== owner || value.base !== base || value.id !== value.name.normalize().toLowerCase()) continue;
    found.push({ name: value.name, global: value.global });
  }
  return found;
}

function result<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function open() {
  const request = indexedDB.open("prism3d-slicer-profiles", 1);
  request.onupgradeneeded = () => {
    const store = request.result.createObjectStore(STORE, { keyPath: ["owner", "id"] });
    store.createIndex("owner", "owner");
    store.createIndex("selection", ["owner", "base"]);
  };
  return result(request);
}

async function transaction<T>(
  signal: AbortSignal,
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => Promise<T>,
) {
  signal.throwIfAborted();
  const db = await open();
  try {
    signal.throwIfAborted();
    const tx = db.transaction(STORE, mode);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("Profile transaction stopped"));
    });
    const abort = () => {
      try {
        tx.abort();
      } catch {
        // Already committed or rolled back.
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      const [answer] = await Promise.all([work(tx.objectStore(STORE)), done]);
      signal.throwIfAborted();
      return answer;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  } finally {
    db.close();
  }
}

/** A local copy is inert. The caller reviews the exact grant before saving and again before applying. */
export async function personalProfiles(
  runtime: BrowserRuntime,
  selection: BrowserSelection,
  cancel: AbortSignal,
): Promise<readonly PersonalProfile[]> {
  const access = ownerAccess(runtime, cancel);
  const base = baseKey(selection);
  if (!access || !base) return [];
  const { owner, signal } = access;
  try {
    const rows: unknown[] = await transaction(signal, "readonly", (store) =>
      result(store.index("selection").getAll([owner, base], MAX_PROFILES)),
    );
    return signal.aborted ? [] : profiles(rows, owner, base);
  } catch {
    return [];
  }
}

function refused(reason: Reason): Save {
  return { status: "refused", reason };
}

function failure(error: unknown): Save {
  if (error instanceof Error && error.name === "ConstraintError") return refused("duplicate");
  if (error instanceof Error && error.name === "QuotaExceededError") return refused("full");
  return refused("unavailable");
}

function capture(model: OpenModel, plate: EditorPlateId, name: string) {
  const label = name.trim().normalize();
  if (!isLabel(label)) return "name";
  const selection = model.plans.read(plate)?.selection;
  const base = selection && baseKey(selection);
  const global = model.plans.process(plate)?.global;
  if (!base || !validGlobal(global)) return "invalid";
  return { base, id: label.toLowerCase(), name: label, global };
}

function editorAccess(runtime: BrowserRuntime, model: OpenModel, cancel: AbortSignal) {
  const access = ownerAccess(runtime, cancel);
  if (!access || !openedInSession(model, access.session) || !runtime.openWork.sessions.includes(model)) return;
  return access;
}

export async function savePersonal(
  runtime: BrowserRuntime,
  model: OpenModel,
  plate: EditorPlateId,
  name: string,
  cancel: AbortSignal,
): Promise<Save> {
  const access = editorAccess(runtime, model, cancel);
  if (!access) return refused("stale");
  const record = capture(model, plate, name);
  if (typeof record === "string") return refused(record);

  // Even a masked Global edit changes the copy without invalidating the plate's slice.
  const stamp = model.editStamp;
  const changed = new AbortController();
  const signal = AbortSignal.any([access.signal, model.signal, changed.signal]);
  const stop = model.subscribe(() => {
    if (stamp !== model.editStamp) changed.abort();
  });
  const { owner } = access;
  try {
    return await transaction(signal, "readwrite", async (store): Promise<Save> => {
      if ((await result(store.index("owner").count(owner))) >= MAX_PROFILES) return refused("full");
      signal.throwIfAborted();
      await result(store.add({ owner, ...record }));
      return { status: "saved" };
    });
  } catch (error) {
    return signal.aborted ? refused("stale") : failure(error);
  } finally {
    stop();
  }
}
