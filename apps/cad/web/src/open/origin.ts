import type { Design } from "../design/design";
import type { Draft } from "../drafts/drafts";
import type { SavedDesign } from "./saved-design";
import type { Shown } from "./worker-side";

/** Where the design comes from, and who to keep it for. */
export interface Origin {
  /** The revision in Library that it is, or that the unsaved design was made from. */
  readonly saved?: SavedDesign | undefined;
  /** Whose changes to keep in this browser. Without it they are only in the open design. */
  readonly profile?: string | undefined;
  /** The unsaved design it goes on with. */
  readonly draft?: Pick<Draft, "id" | "stamp" | "isFromDevice"> | undefined;
}

/** What to show until the worker has something. */
export const opening = (design: Design): Shown => ({
  state: { number: 1, design },
  canUndo: false,
  canRedo: false,
  isBuilding: true,
  failures: new Map(),
});
