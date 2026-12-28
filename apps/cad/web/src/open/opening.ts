import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { type Draft, readDraft } from "../drafts/drafts";
import { Editing } from "./editing";
import { OpenDesign } from "./open-design";
import type { Origin } from "./origin";
import { type FileStatus, nameOf, readSaved, type SavedDesign, whileSameAccess } from "./saved-design";

/** A file and where it is from, or why there is none. */
type Read = (Origin & { readonly file: Blob }) | NonNullable<FileStatus["reason"]>;

/** A design to open. `status` is what to show until it is there. */
export interface Opening {
  readonly status: FileStatus;
  readonly read: (signal?: AbortSignal) => Promise<Read>;
}

/** Ordinary opens can finish in the background; linked opens are limited to their visit. */
export async function openDesign(
  runtime: BrowserRuntime,
  { status, read }: Opening,
  tell: (status: FileStatus | undefined) => void,
  signal?: AbortSignal,
) {
  const allowed = whileSameAccess(runtime, signal);
  tell(status);
  const given = await read(signal);
  if (!allowed()) return clearIfPresent(tell, signal);
  if (typeof given === "string") return tell({ ...status, reason: given });
  const { file, ...origin } = given;
  const name = status.isDraft ? status.name : nameOf(status.name);
  const result = await holdOpened(runtime, new OpenDesign(name, file, origin), allowed, signal);
  if (result === true) return;
  if (result && allowed()) tell({ ...status, reason: result });
  else clearIfPresent(tell, signal);
}

function clearIfPresent(tell: (status: FileStatus | undefined) => void, signal: AbortSignal | undefined) {
  if (!signal?.aborted) tell(undefined);
}

async function holdOpened(runtime: BrowserRuntime, design: OpenDesign, allowed: () => boolean, signal?: AbortSignal) {
  const reason = await waitForWorker(design, signal);
  // Another visit can have opened one in the meantime.
  if (!reason && allowed() && !runtime.openWork.find((session) => session instanceof OpenDesign)) {
    runtime.openWork.hold(design);
    return true;
  }
  design.close();
  return reason;
}

async function waitForWorker(design: OpenDesign, signal: AbortSignal | undefined) {
  if (!signal) return design.opened;
  if (signal.aborted) return undefined;
  const stopped = Promise.withResolvers<undefined>();
  const stop = () => stopped.resolve(undefined);
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([design.opened, stopped.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export const fromDevice = (runtime: BrowserRuntime, file: File, profile: string | undefined): Opening => ({
  status: { name: file.name },
  read: async () => ({ file, profile, editing: new Editing(runtime) }),
});

export const fromLibrary = (runtime: BrowserRuntime, saved: SavedDesign, profile: string | undefined): Opening => ({
  status: { name: saved.fileName, saved },
  async read(signal) {
    const file = await readSaved(runtime, saved, signal);
    return typeof file === "string" ? file : { file, saved, profile, editing: new Editing(runtime) };
  },
});

export const fromBrowser = (runtime: BrowserRuntime, { id, name, profile }: Draft): Opening => ({
  status: { name, isDraft: true },
  async read() {
    try {
      const found = await readDraft(id, profile);
      return found ? { ...found, saved: found.draft.saved, profile, editing: new Editing(runtime) } : "discarded";
    } catch (error) {
      console.error(error);
      return "failed";
    }
  },
});
