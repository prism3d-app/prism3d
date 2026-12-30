import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { type Draft, listDrafts } from "../../drafts/drafts";
import { draftProfile } from "../../open/draft-profile";
import type { SavedDesign } from "../../open/saved-design";

/** Changes to a design in Library that this browser kept. */
export type Changes = Draft & { readonly saved: SavedDesign };

const isChanges = (draft: Draft): draft is Changes => draft.saved !== undefined;

/** Who has been asked since this document loaded. */
const asked = new WeakMap<BrowserRuntime, Set<string>>();

async function newest(profile: string, isWanted: (changes: Changes) => boolean) {
  try {
    return (await listDrafts(profile)).filter(isChanges).find(isWanted);
  } catch (error) {
    // The list of unsaved designs is there without it.
    console.error(error);
    return undefined;
  }
}

/** What a reload or a closed tab interrupted. Only once, because after that the person knows of it. */
export async function interrupted(runtime: BrowserRuntime) {
  const profile = draftProfile(runtime);
  const before = asked.get(runtime) ?? new Set();
  if (!profile || before.has(profile)) return undefined;
  asked.set(runtime, before.add(profile));
  return newest(profile, () => true);
}

/** The person's own changes to exactly that revision. */
export async function changesTo(runtime: BrowserRuntime, { revisionId }: SavedDesign) {
  const profile = draftProfile(runtime);
  return profile ? newest(profile, ({ saved }) => saved.revisionId === revisionId) : undefined;
}
