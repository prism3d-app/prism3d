import type { SavedRevision } from "@prism3d/shared/library";
import type { BrowserRuntime } from "@prism3d/shared/runtime";
import type { JobAddress } from "./api";
import { type Destination, failed, type Item, type Receipt, type SaveInput, saveSlice } from "./save-api";
import type { ServerSlice } from "./slice";
import { type Checksum, newId, type Profile, type ResultFile, type Server } from "./wire";

export type { Destination, SavedSlice } from "./save-api";

export interface SliceSaveTarget extends JobAddress {
  readonly number: number;
  readonly server: Server;
  readonly version: string;
  readonly profile: Profile;
  readonly inputChecksum?: Checksum;
  readonly result?: ResultFile;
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
    result: screen.job.state.result,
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
    readonly targets: readonly SliceSaveTarget[],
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

  get needsResolution() {
    return this.#progress.status === "saving" || (this.#progress.status === "failed" && this.#uncertain);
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
      this.#show(await this.runtime.mutate(saveSlice, this.save));
    } catch {
      this.#show(failed(this.runtime.session === this.#session ? "lost_reply" : "sign_in"));
    }
  }
}

export type SavePlate = { readonly target: SliceSaveTarget; readonly parent?: string };
type Choice = { readonly destination: Destination; readonly title: string };

function items(fileName: string, plates: readonly SavePlate[]): readonly Item[] {
  return plates.map(({ target, parent }) => ({
    job: target.id,
    plate: target.plate,
    number: target.number,
    name: sliceName(fileName, target.number),
    ...(parent && { parent_revision_id: parent }),
  }));
}

type SaveBook = Map<string, ConfirmedSave>;
const attempts = new WeakMap<ServerSlice, SaveBook>();
const addressKey = ({ id, plate }: JobAddress) => `${id}/${plate}`;
const selectionKey = (targets: readonly JobAddress[]) => targets.map(addressKey).sort().join(",");

function saves(slice: ServerSlice) {
  const before = attempts.get(slice);
  if (before) return before;
  const book: SaveBook = new Map();
  attempts.set(slice, book);
  return book;
}

/** An unknown reply must be settled before any overlapping save can write. */
export function previousSave(slice: ServerSlice, targets: readonly SliceSaveTarget[]) {
  const book = saves(slice);
  const keys = new Set(targets.map(addressKey));
  const uncertain = [...book.values()].find(
    (save) => save.needsResolution && save.targets.some((target) => keys.has(addressKey(target))),
  );
  return uncertain ?? book.get(selectionKey(targets));
}

export function librarySave(slice: ServerSlice, plates: readonly SavePlate[], source: SavedRevision) {
  return startSave(
    slice,
    plates.map(({ target }) => target),
    {
      kind: "library",
      source,
      intent: { destination: source.projectId, save_id: newId(), items: items(source.fileName, plates) },
    },
  );
}

export function deviceSave(slice: ServerSlice, targets: readonly SliceSaveTarget[], source: File, choice: Choice) {
  return startSave(slice, targets, {
    kind: "device",
    source,
    projectTitle: choice.title,
    intent: {
      destination: choice.destination,
      save_id: newId(),
      items: items(
        source.name,
        targets.map((target) => ({ target })),
      ),
    },
  });
}

export function forgetRefusedSave(slice: ServerSlice, save: ConfirmedSave) {
  if (save.canChangeDestination) saves(slice).delete(selectionKey(save.targets));
}

function startSave(slice: ServerSlice, targets: readonly SliceSaveTarget[], save: SaveInput) {
  const previous = previousSave(slice, targets);
  if (previous) return previous;
  const next = new ConfirmedSave(slice.runtime, targets, save);
  saves(slice).set(selectionKey(targets), next);
  return next;
}
