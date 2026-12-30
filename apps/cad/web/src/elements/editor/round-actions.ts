import { acceptRound, cornerAt, pickRound, type RoundDraft, removeRound, tryRound } from "./round-draft";
import type { RoundActions } from "./round-workspace";
import type { Drawing } from "./sketch-mode";

export function roundActions(
  current: () => RoundDraft | undefined,
  show: (mode: RoundDraft | Drawing, focus?: string) => void,
): RoundActions {
  const choose = (after: string) => {
    const mode = current();
    if (mode) show(pickRound(mode, after), "#cad-round-radius");
  };
  const back = (mode: RoundDraft, input?: RoundDraft["input"]) =>
    show(input ? acceptRound(mode, input) : mode.draft, ".cad-sketch-round");
  return {
    choose,
    pick(point, scale) {
      const mode = current();
      const after = mode && cornerAt(mode, point, scale);
      if (after) choose(after);
    },
    radius(radius) {
      const mode = current();
      if (mode?.selection) show({ ...mode, selection: { after: mode.selection.after, radius } });
    },
    apply(event) {
      event.preventDefault();
      const mode = current();
      if (!mode?.selection) return;
      const next = tryRound(mode);
      if (next) back(mode, next.candidate);
      else show({ ...mode, selection: { ...mode.selection, issue: true } }, "#cad-round-radius");
    },
    remove() {
      const mode = current();
      if (mode) back(mode, removeRound(mode));
    },
    cancel() {
      const mode = current();
      if (mode) back(mode);
    },
  };
}
