import { type Design, randomToken } from "../design/design";
import type { Draft } from "../drafts/drafts";
import type { Editing } from "./editing";
import type { Place } from "./keeper";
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
  /** Holds its file in Library. Without it nobody is kept from editing the same one. */
  readonly editing?: Editing | undefined;
}

/** What to show until the worker has something. */
export const opening = (design: Design): Shown => ({
  state: { number: 1, design },
  canUndo: false,
  canRedo: false,
  isBuilding: true,
  isPaused: false,
  failures: new Map(),
});

/** What to show while another worker opens the design as it was. It counts from 1 again and has nothing to undo. */
export function reopening(shown: Shown): Shown {
  const state = { ...shown.state, number: 1 };
  const view = shown.view && { ...shown.view, number: 0 };
  return {
    ...shown,
    state,
    view,
    canUndo: false,
    canRedo: false,
    isBuilding: true,
    isPaused: false,
    stopped: undefined,
  };
}

/** Until the replacement worker builds, the page may still be drawing its predecessor's result. */
export function keepDrawing(next: Shown, prior: Shown, hasDrawing: boolean): Shown {
  if (!hasDrawing || prior.view?.number !== 0 || (next.view && next.view.number > 0)) return next;
  return { ...next, view: prior.view };
}

/** Where to keep its changes in this browser. */
export function placeOf(name: string, { profile, draft, saved }: Origin, isFromDevice: boolean): Place | undefined {
  if (!profile) return undefined;
  const id = draft?.id ?? randomToken();
  return { id, profile, name, isFromDevice, saved, writer: randomToken(), seen: draft?.stamp };
}
