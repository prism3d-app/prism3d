import { type SketchInput, sketchInputOf } from "../../sketch/sketch";
import { sketchCommand } from "./sketch-input";
import { type Drawing, drawing } from "./sketch-mode";

/** A mode that draws the open sketch's outline again, and can add the result as a sketch of its own. */
export interface Beside {
  readonly draft: Drawing;
  /** The sketch as Finish sketch would save it. */
  readonly source: SketchInput;
  readonly pending?: boolean | undefined;
  readonly issue?: string | undefined;
}

export const stale = "The design changed or became read only. Cancel and reopen the sketch.";

/** Whether the sketch is already saved just as it is drawn. */
export function saved({ draft, source }: Beside) {
  const before = draft.step && sketchInputOf(draft.step);
  return !!before && JSON.stringify(before) === JSON.stringify(source);
}

/** The open sketch with a new outline in place of its own. Nothing is saved until the sketch is finished. */
export function replaced({ draft }: Beside, input: SketchInput, area: Drawing["area"]): Drawing {
  if (input.shape === draft.input.shape) return { ...draft, input, area, issue: undefined } as Drawing;
  const { mode } = drawing(draft.open, input, { outline: draft.outline, step: draft.step, insertion: draft.insertion });
  return { ...mode, area };
}

/**
 * Add a sketch beside the open one, by the same commands as any other sketch: one that saves the open sketch when
 * it has changes, and one that adds the new one. `what` names the new sketch in what is said when either fails.
 */
export async function addBeside<M extends Beside>(
  mode: M,
  input: SketchInput,
  what: string,
  current: () => M | undefined,
  show: (mode: M | undefined, focus?: string) => void,
) {
  const { draft } = mode;
  const pending = { ...mode, pending: true, issue: undefined };
  const settle = (issue: string | undefined) => {
    if (current() !== pending) return;
    if (issue) show({ ...mode, issue });
    else show(undefined, ".cad-sketch-start");
  };
  show(pending);
  if (!saved(mode)) {
    const kept = await draft.open.run(sketchCommand(mode.source, draft.base.design, draft.step));
    if (!kept?.ok)
      return settle(`CAD couldn’t save this sketch, so the ${what} wasn’t added. Your changes are still here.`);
  }
  const added = await draft.open.run(sketchCommand(input, draft.open.shown.state.design));
  settle(added?.ok ? undefined : `CAD couldn’t add the ${what} as a new sketch.`);
}
