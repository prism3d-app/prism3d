import { isRecord } from "@prism3d/shared/cad/shape";
import type { BrowserRuntime, Mutation } from "@prism3d/shared/runtime";
import type { JobAddress } from "./api";
import type { ServerSlice } from "./slice";
import { newId, type Profile, type Server } from "./wire";

type SaveInput = JobAddress & {
  readonly destination: string;
  readonly save_id: string;
  readonly name: string;
};

type Receipt =
  { readonly status: "saved"; readonly revision: string } | { readonly status: "failed"; readonly code: string };

const owner = { id: "slicer" };
const revisionId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const saveSlice: Mutation<SaveInput, Receipt> = {
  owner,
  transient: true,
  record: ({ id }) => ["server-job", id],
  async write({ id, plate, ...intent }, { request }) {
    const response = await request(`jobs/${encodeURIComponent(id)}/${encodeURIComponent(plate)}/save`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(intent),
      redirect: "error",
      signal: AbortSignal.timeout(120_000),
    });
    const value: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const code = isRecord(value) ? value["code"] : undefined;
      return { status: "failed", code: typeof code === "string" ? code : `http_${response.status}` };
    }
    return typeof value === "string" && revisionId.test(value)
      ? { status: "saved", revision: value }
      : { status: "failed", code: "lost_reply" };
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
  readonly #listeners = new Set<() => void>();
  readonly #session;

  constructor(
    readonly runtime: BrowserRuntime,
    readonly input: SaveInput,
  ) {
    this.#session = runtime.session;
  }

  get progress() {
    return this.#progress;
  }

  listen(change: () => void) {
    this.#listeners.add(change);
    return () => this.#listeners.delete(change);
  }

  #show(progress: Progress) {
    this.#progress = progress;
    for (const listener of this.#listeners) listener();
  }

  async confirm() {
    if (this.#progress.status === "saving" || this.#progress.status === "saved") return;
    if (!this.#session || this.runtime.session !== this.#session) {
      this.#show({ status: "failed", code: "sign_in" });
      return;
    }
    this.#show({ status: "saving" });
    try {
      this.#show(await this.runtime.mutate(saveSlice, this.input));
    } catch {
      this.#show({ status: "failed", code: this.runtime.session === this.#session ? "lost_reply" : "sign_in" });
    }
  }
}

const saves = new WeakMap<ServerSlice, ConfirmedSave>();

export function saveFor(slice: ServerSlice, target: SliceSaveTarget, destination: string, fileName: string) {
  const saved = saves.get(slice);
  if (saved?.input.id === target.id && saved.input.plate === target.plate) return saved;
  const next = new ConfirmedSave(slice.runtime, {
    id: target.id,
    plate: target.plate,
    destination,
    save_id: newId(),
    name: sliceName(fileName, target.number),
  });
  saves.set(slice, next);
  return next;
}
