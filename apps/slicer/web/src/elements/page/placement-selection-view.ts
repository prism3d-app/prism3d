import { html, nothing } from "lit";
import type { EditorPlateId } from "../../open/editor-document";
import { partKey } from "../../open/part-placements";
import type { PreviewOccurrence } from "../../open/preview-selection";
import { partName } from "./part-dialogs";

export const tools = ["select", "move", "rotate", "scale", "lay-flat"] as const;
export type Tool = (typeof tools)[number];
const labels: Record<Tool, string> = {
  select: "Select",
  move: "Move",
  rotate: "Rotate",
  scale: "Scale",
  "lay-flat": "Lay flat",
};

export function selectionSummary(plate: EditorPlateId | undefined, selected: readonly PreviewOccurrence[]) {
  const first = selected[0];
  if (!first) return;
  return {
    selectionTitle: partName({ name: first.name, index: first.part.index, ref: first.part }),
    selectionCount: selected.length,
    selectionKey: `${plate ?? ""}/${selected.map(({ part }) => partKey(part)).join(",")}`,
  };
}

export function selectionButton(
  name: string,
  selected: boolean,
  enabled: boolean,
  choose: (event: MouseEvent) => void,
  description?: string,
) {
  return html`<button type="button" class="slicer-page-part-select" aria-label=${`Select ${name}`}
    aria-describedby=${description ?? nothing} aria-pressed=${selected} ?disabled=${!enabled} @click=${choose}>
    <span aria-hidden="true">${selected ? "●" : "○"}</span> <bdi>${name}</bdi></button>`;
}

export function placementToolbar(mode: Tool, choose: (tool: Tool, event: Event) => void, extra?: unknown) {
  return html`<div class="slicer-page-placement-tools" role="group" aria-label="Part placement">
    ${tools.map(
      (tool) => html`<button type="button" class="chip slicer-page-placement-toggle" aria-pressed=${mode === tool}
      data-placement-tool=${tool} aria-keyshortcuts=${tool === "lay-flat" ? "F" : nothing}
      @click=${(event: Event) => choose(tool, event)}>
      ${labels[tool]}</button>`,
    )}${extra}</div>`;
}
