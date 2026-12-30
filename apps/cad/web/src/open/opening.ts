import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { type Draft, readDraft } from "../drafts/drafts";
import { draftProfile } from "./draft-profile";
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

type Tell = (status: FileStatus | undefined) => void;

/** Ordinary opens can finish in the background; linked opens are limited to their visit. */
export async function openDesign(runtime: BrowserRuntime, { status, read }: Opening, tell: Tell, signal?: AbortSignal) {
  const allowed = whileSameAccess(runtime, signal);
  tell(status);
  const given = await read(signal);
  if (!allowed()) return tell(undefined);
  if (typeof given === "string") return tell({ ...status, reason: given });
  const { file, ...origin } = given;
  const name = status.isDraft ? status.name : nameOf(status.name);
  const result = await holdOpened(runtime, new OpenDesign(name, file, origin), allowed, signal);
  if (result !== true) tell(result && allowed() ? { ...status, reason: result } : undefined);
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

function waitForWorker(design: OpenDesign, signal: AbortSignal | undefined) {
  if (!signal) return design.opened;
  const stopped = Promise.withResolvers<undefined>();
  const stop = () => stopped.resolve(undefined);
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  return Promise.race([design.opened, stopped.promise]).finally(() => signal.removeEventListener("abort", stop));
}

export function browserOrigin(runtime: BrowserRuntime): Origin {
  const profile = draftProfile(runtime);
  return { profile, temporary: !profile, editing: new Editing(runtime) };
}

export const fromDevice = (runtime: BrowserRuntime, file: File): Opening => ({
  status: { name: file.name },
  read: async () => ({ file, ...browserOrigin(runtime) }),
});

export const fromLibrary = (runtime: BrowserRuntime, saved: SavedDesign): Opening => ({
  status: { name: saved.fileName, saved },
  async read(signal) {
    const file = await readSaved(runtime, saved, signal);
    return typeof file === "string" ? file : { file, saved, ...browserOrigin(runtime) };
  },
});

export const fromBrowser = (runtime: BrowserRuntime, { id, name, profile }: Draft): Opening => ({
  status: { name, isDraft: true },
  async read() {
    if (draftProfile(runtime) !== profile) return "discarded";
    try {
      const found = await readDraft(id, profile);
      return found ? { ...found, saved: found.draft.saved, profile, editing: new Editing(runtime) } : "discarded";
    } catch (error) {
      console.error(error);
      return "failed";
    }
  },
});
