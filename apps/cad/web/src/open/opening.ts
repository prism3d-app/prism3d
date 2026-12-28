import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { type Draft, readDraft } from "../drafts/drafts";
import { Editing } from "./editing";
import type { Origin } from "./origin";
import { type FileStatus, readSaved, type SavedDesign } from "./saved-design";

/** A file and where it is from, or why there is none. */
type Read = (Origin & { readonly file: Blob }) | NonNullable<FileStatus["reason"]>;

/** A design to open. `status` is what to show until it is there. */
export interface Opening {
  readonly status: FileStatus;
  readonly read: () => Promise<Read>;
}

export const fromDevice = (runtime: BrowserRuntime, file: File, profile: string | undefined): Opening => ({
  status: { name: file.name },
  read: async () => ({ file, profile, editing: new Editing(runtime) }),
});

export const fromLibrary = (runtime: BrowserRuntime, saved: SavedDesign, profile: string | undefined): Opening => ({
  status: { name: saved.fileName, saved },
  async read() {
    const file = await readSaved(runtime, saved);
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
