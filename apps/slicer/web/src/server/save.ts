import { isRecord } from "@prism3d/shared/cad/shape";
import type { BrowserRuntime, Mutation } from "@prism3d/shared/runtime";
import type { JobAddress } from "./api";
import type { ServerSlice } from "./slice";
import { newId, type Profile, type Server } from "./wire";

type Intent = {
  readonly save_id: string;
  readonly name: string;
};

export type Destination =
  { readonly type: "existing"; readonly project_id: string } | { readonly type: "new"; readonly title: string };
type SaveInput =
  | { readonly kind: "library"; readonly intent: Intent & { readonly destination: string } }
  | {
      readonly kind: "device";
      readonly intent: Intent & { readonly destination: Destination };
      readonly source: File;
      readonly projectTitle: string;
    };

export type SavedSlice = { readonly status: "saved"; readonly project: string; readonly revision: string };
type Failed = { readonly status: "failed"; readonly code: string; readonly uncertain: boolean };
type Receipt = SavedSlice | Failed;

const uuid = (value: unknown): value is string =>
  typeof value === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
const failed = (code: string, uncertain = true): Failed => ({ status: "failed", code, uncertain });

function receipt(save: SaveInput, value: unknown): SavedSlice | undefined {
  if (save.kind === "library") {
    return uuid(value) ? { status: "saved", project: save.intent.destination, revision: value } : undefined;
  }
  return deviceReceipt(save.intent.destination, value);
}

function deviceReceipt(where: Destination, value: unknown): SavedSlice | undefined {
  if (!isRecord(value)) return undefined;
  const { project_id: project, source_revision_id: source, revision_id: revision } = value;
  if (where.type === "existing" && where.project_id !== project) return undefined;
  return uuid(project) && uuid(source) && uuid(revision) && source !== revision
    ? { status: "saved", project, revision }
    : undefined;
}

function requestBody(save: SaveInput) {
  if (save.kind === "library") {
    return {
      body: JSON.stringify(save.intent),
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(120_000),
    };
  }
  const body = new FormData();
  body.set("plan", JSON.stringify(save.intent));
  body.set("source", save.source);
  // The source upload and the two managed writes have independent server deadlines.
  return { body, headers: { "x-prism3d-upload": "1" }, signal: AbortSignal.timeout(720_000) };
}

const saveSlice: Mutation<{ readonly address: JobAddress; readonly save: SaveInput }, Receipt> = {
  owner: { id: "slicer" },
  transient: true,
  record: ({ address }) => ["server-job", address.id],
  async write({ address: { id, plate }, save }, { request }) {
    const action = save.kind === "library" ? "save" : "save-device";
    const response = await request(`jobs/${encodeURIComponent(id)}/${encodeURIComponent(plate)}/${action}`, {
      method: "POST",
      redirect: "error",
      ...requestBody(save),
    });
    const value: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const code = isRecord(value) ? value["code"] : undefined;
      const status = response.status;
      return failed(
        typeof code === "string" ? code : `http_${status}`,
        status >= 500 || status === 408 || status === 409,
      );
    }
    return receipt(save, value) ?? failed("lost_reply");
  },
};

export interface SliceSaveTarget extends JobAddress {
  readonly number: number;
  readonly server: Server;
  readonly version: string;
  readonly profile: Profile;
}

export function saveTarget(slice: ServerSlice | undefined): SliceSaveTarget | undefined {
  const screen = slice?.screen;
  if (screen?.status !== "tracking" || screen.job?.state.status !== "sliced") return undefined;
  return {
    ...screen.address,
    number: screen.number,
    profile: screen.profile,
    server: screen.job.server,
    version: screen.job.version,
  };
}

// Projects validates 255 UTF-8 bytes including the longest sliced extension, ".bgcode".
const NAME_BYTES = 248;

export function sliceName(fileName: string, plate: number) {
  const dot = fileName.lastIndexOf(".");
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const label = ` · Plate ${String(plate).padStart(2, "0")}`;
  const bytes = new TextEncoder();
  let used = bytes.encode(label).length;
  let short = "";
  for (const character of stem) {
    used += bytes.encode(character).length;
    if (used > NAME_BYTES) break;
    short += character;
  }
  return `${short.trimEnd() || "Sliced file"}${label}`;
}

type Progress = { readonly status: "ready" | "saving" } | Receipt;

export class ConfirmedSave {
  #progress: Progress = { status: "ready" };
  #uncertain = false;
  readonly #listeners = new Set<() => void>();
  readonly #session;

  constructor(
    private readonly runtime: BrowserRuntime,
    readonly address: JobAddress,
    private readonly save: SaveInput,
  ) {
    this.#session = runtime.session;
  }

  get progress() {
    return this.#progress;
  }

  get projectTitle() {
    return this.save.kind === "device" ? this.save.projectTitle : undefined;
  }

  get canChangeDestination() {
    return this.#progress.status === "failed" && !this.#uncertain;
  }

  listen(change: () => void) {
    this.#listeners.add(change);
    return () => this.#listeners.delete(change);
  }

  #show(progress: Progress) {
    this.#progress = progress;
    if (progress.status === "failed" && progress.uncertain) this.#uncertain = true;
    for (const listener of this.#listeners) listener();
  }

  async confirm() {
    if (this.#progress.status === "saving" || this.#progress.status === "saved") return;
    if (!this.#session || this.runtime.session !== this.#session) {
      this.#show(failed("sign_in", false));
      return;
    }
    this.#show({ status: "saving" });
    try {
      this.#show(await this.runtime.mutate(saveSlice, { address: this.address, save: this.save }));
    } catch {
      this.#show(failed(this.runtime.session === this.#session ? "lost_reply" : "sign_in"));
    }
  }
}

const saves = new WeakMap<ServerSlice, ConfirmedSave>();

export function previousSave(slice: ServerSlice, target: SliceSaveTarget) {
  const saved = saves.get(slice);
  return saved?.address.id === target.id && saved.address.plate === target.plate ? saved : undefined;
}

export function librarySave(slice: ServerSlice, target: SliceSaveTarget, destination: string, fileName: string) {
  return (
    previousSave(slice, target) ??
    startSave(slice, target, {
      kind: "library",
      intent: { destination, save_id: newId(), name: sliceName(fileName, target.number) },
    })
  );
}

export function deviceSave(
  slice: ServerSlice,
  target: SliceSaveTarget,
  source: File,
  choice: { readonly destination: Destination; readonly title: string },
) {
  return startSave(slice, target, {
    kind: "device",
    source,
    projectTitle: choice.title,
    intent: { destination: choice.destination, save_id: newId(), name: sliceName(source.name, target.number) },
  });
}

export function forgetRefusedSave(slice: ServerSlice, save: ConfirmedSave) {
  if (saves.get(slice) === save && save.canChangeDestination) saves.delete(slice);
}

function startSave(slice: ServerSlice, target: SliceSaveTarget, save: SaveInput) {
  const next = new ConfirmedSave(slice.runtime, target, save);
  saves.set(slice, next);
  return next;
}
