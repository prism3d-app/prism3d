import type { Flat } from "../../engine/engine";
import type { SketchLink } from "../../sketch/links";
import { type LinkDraft, previewLink, removeLink, selectPair } from "./link-draft";
import { type LinkKind, type LinkPick, pickLink } from "./link-picks";
import type { Drawing } from "./sketch-mode";

export const linkFocus = ".cad-editor-link-kind, .cad-editor-link-remove, .cad-editor-link-cancel";
const tool = ".cad-editor-link-tool";

export function linkActions(
  current: () => LinkDraft | undefined,
  show: (mode: LinkDraft | Drawing, focus?: string) => void,
) {
  const select = (pick: LinkPick) => {
    const mode = current();
    if (!mode?.pair) return;
    if (pick.step) show({ ...mode, pair: { ...mode.pair, fixed: pick }, issue: undefined });
    else show(selectPair(mode, mode.pair.kind, pick));
  };
  return {
    select,
    keepSelection() {
      const mode = current();
      if (mode) show({ ...mode, issue: undefined }, linkFocus);
    },
    kind(kind: LinkKind) {
      const mode = current();
      if (mode) show(selectPair(mode, kind));
    },
    axis(axis: string) {
      const mode = current();
      if (mode?.pair) show({ ...mode, pair: { ...mode.pair, axis }, issue: undefined });
    },
    click(picks: readonly LinkPick[], point: Flat, scale: number) {
      const mode = current();
      if (!mode) return;
      const pick = pickLink(picks, point, scale);
      if (!pick) show({ ...mode, issue: "Pick a highlighted edge or point, or choose from the lists." });
      else if (pick === "ambiguous") show({ ...mode, issue: "More than one item is here. Choose from the lists." });
      else select(pick);
    },
    submit(event: SubmitEvent) {
      event.preventDefault();
      const mode = current();
      if (!mode || mode.issue) return;
      const preview = previewLink(mode);
      if (preview && typeof preview !== "string") show(preview.next, tool);
    },
    remove(link: SketchLink) {
      const mode = current();
      if (mode) show(removeLink(mode, link), tool);
    },
    cancel() {
      const mode = current();
      if (mode) show(mode.draft, tool);
    },
  };
}

export type LinkActions = ReturnType<typeof linkActions>;
