import type { Corner } from "./sketch-input";
import type { SketchDraft } from "./sketch-workspace";

const arrows = new Map<string, Corner>([
  ["ArrowLeft", [-1, 0]],
  ["ArrowRight", [1, 0]],
  ["ArrowUp", [0, 1]],
  ["ArrowDown", [0, -1]],
]);

function onCanvas({ area: [left, top, width, height] }: SketchDraft, [x, y]: Corner): Corner {
  return [Math.min(left + width, Math.max(left, x)), Math.min(-top, Math.max(-top - height, y))];
}

type CursorDraft = SketchDraft & { readonly cursor?: Corner | undefined };
export const startCursor = (draft: CursorDraft) => draft.cursor ?? onCanvas(draft, [0, 0]);

export function positionStart(
  draft: CursorDraft,
  actions: { cursor(point: Corner): void; pick(point: Corner): void },
  event: KeyboardEvent,
) {
  const [x, y] = startCursor(draft);
  const step = event.shiftKey ? 10 : 1;
  const direction = arrows.get(event.key);
  if (direction) actions.cursor(onCanvas(draft, [x + direction[0] * step, y + direction[1] * step]));
  else if (event.key === "Enter" && !event.repeat) actions.pick([x, y]);
  else return;
  event.preventDefault();
}
