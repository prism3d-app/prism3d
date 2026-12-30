import { type Design, randomToken } from "../design/design";
import type { Draft } from "../drafts/drafts";
import type { Editing } from "./editing";
import type { Place } from "./keeper";
import type { SavedDesign } from "./saved-design";
import type { RecoveryFiles, Shown, ToWorker } from "./worker-messages";

/** Where the design comes from, and who to keep it for. */
export interface Origin {
  /** The revision in Library that it is, or that the unsaved design was made from. */
  readonly saved?: SavedDesign | undefined;
  /** Whose changes to keep in this browser. Without it they are only in the open design. */
  readonly profile?: string | undefined;
  /** Open work is memory-only on shared browsers, even for the owner. */
  readonly temporary?: boolean;
  /** The unsaved design it goes on with. */
  readonly draft?: Pick<Draft, "id" | "stamp" | "isFromDevice"> | undefined;
  /** Holds its file in Library. Without it nobody is kept from editing the same one. */
  readonly editing?: Editing | undefined;
}

export type DesignSource = Design | Blob | { readonly stepFile: Blob; readonly sourceName: string };

/** What to show until the worker has something. */
export const opening = (design: Design): Shown => ({
  state: { number: 1, design },
  canUndo: false,
  canRedo: false,
  isBuilding: true,
  isPaused: false,
  failures: new Map(),
});

export function openingMessage(
  source: DesignSource,
  design: Design | undefined,
  shown: Shown,
  place?: Place,
  sources?: RecoveryFiles,
): ToWorker {
  const keeping = { place, isChanged: shown.kept !== undefined, number: shown.state.number };
  if (source instanceof Blob) return { type: "read", file: source, design, sources, ...keeping };
  if (design && sources) return { type: "open", design, sources, ...keeping };
  if ("stepFile" in source) {
    const file = source.stepFile;
    return design
      ? { type: "restore-step", file, design, ...keeping }
      : { type: "inspect-step", file, name: source.sourceName };
  }
  return { type: "open", design: design ?? source, ...keeping };
}

/** After a worker fault an outstanding write may not have reached the browser. */
export function workerFailed(shown: Shown): Shown {
  const kept = shown.kept === "writing" ? "failed" : shown.kept;
  return { ...shown, isBuilding: false, canUndo: false, canRedo: false, stopped: "fault", kept, repair: undefined };
}

/** Another worker has nothing to undo, but must not reuse numbers from the one it replaced. */
export function reopening(shown: Shown): Shown {
  const state = { ...shown.state, number: shown.state.number + 1 };
  const view = shown.view && { ...shown.view, number: 0 };
  return {
    ...shown,
    state,
    view,
    canUndo: false,
    canRedo: false,
    isBuilding: true,
    isPaused: false,
    repair: undefined,
    stopped: undefined,
  };
}

/** Until the replacement worker builds, the page may still be drawing its predecessor's result. */
export function keepDrawing(next: Shown, prior: Shown, hasDrawing: boolean): Shown {
  if (!hasDrawing || prior.view?.number !== 0 || (next.view && next.view.number > 0)) return next;
  return { ...next, view: prior.view, sketchFrames: prior.sketchFrames };
}

/** Where to keep its changes in this browser. */
export function placeOf(name: string, { profile, draft, saved }: Origin, isFromDevice: boolean): Place | undefined {
  if (!profile) return undefined;
  const id = draft?.id ?? randomToken();
  return { id, profile, name, isFromDevice, saved, writer: randomToken(), seen: draft?.stamp };
}
