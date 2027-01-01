import { html, nothing } from "lit";
import type { CopySource } from "../../open/model-copy";
import type { FillDraft } from "../../open/model-fill";
import { partKey } from "../../open/part-placements";
import { referenceLabel } from "./arrange-overflow";
import { partName } from "./part-dialogs";
import { plateLabel } from "./server-slice";

export type FillView =
  | { readonly kind: "working" }
  | { readonly kind: "notice"; readonly title: string; readonly detail: string; readonly withoutReference?: true }
  | {
      readonly kind: "preview";
      readonly draft: FillDraft;
      readonly selected: readonly CopySource[];
      readonly locked: readonly CopySource[];
    };

function copies(n: number) {
  return `${n} ${n === 1 ? "copy" : "copies"}`;
}

function context(plate: { readonly number: number; readonly name: string | null }, selected: readonly CopySource[]) {
  const [source] = selected;
  const selection =
    source && selected.length === 1
      ? `Selected: ${partName({ name: source.name, index: source.part.index, ref: source.part })}`
      : `${selected.length} selected`;
  return `${plateLabel(plate.number)}${plate.name ? ` · ${plate.name}` : ""} / ${selection}`;
}

function lockedLine(parts: readonly CopySource[]) {
  if (!parts.length) return nothing;
  const [first] = parts;
  const name =
    first && parts.length === 1 ? partName({ name: first.name, index: first.part.index, ref: first.part }) : undefined;
  return html`<p class="slicer-page-arrange-line">${
    name ? `${name} is locked and is not copied.` : `${parts.length} locked parts are not copied.`
  }</p>`;
}

function bySource(draft: FillDraft, selected: readonly CopySource[]) {
  if (draft.counts.length < 2) return nothing;
  const names = new Map(
    selected.map(({ part, name }) => [partKey(part), partName({ name, index: part.index, ref: part })]),
  );
  const counts = draft.counts.map(({ part, count }) => `${count} of ${names.get(partKey(part)) ?? "part"}`);
  return html`<p class="slicer-page-caption slicer-page-arrange-line">${counts.join(" · ")}</p>`;
}

function fillSummary(view: Extract<FillView, { kind: "preview" }>, existing: number) {
  const { draft, selected, locked } = view;
  return html`
    <p class="slicer-page-arrange-line" role="status">${copies(draft.count)} ${draft.limited ? "verified" : "proposed"} ·
      ${existing + draft.count} parts after adding.</p>
    ${bySource(draft, selected)}${lockedLine(locked)}
    ${draft.limited ? html`<p class="slicer-page-arrange-line">The search reached its limit; more may fit. Only the copies shown will be added.</p>` : nothing}
    <p class="slicer-page-caption slicer-page-arrange-line">Dashed outlines show proposed copies. Existing parts stay in place. This is not a fit check for your printer.</p>`;
}

function panelTitle(view: FillView) {
  if (view.kind === "notice") return view.title;
  return view.kind === "preview" && view.draft.limited ? "Search ended early" : "Fill the bed";
}

export function fillPanel(
  view: FillView,
  plate: { readonly number: number; readonly name: string | null; readonly items: number },
  selected: readonly CopySource[],
  close: () => void,
  add: () => void,
) {
  return html`<section class="slicer-page-arrange-notice" role="region" aria-labelledby="slicer-fill-title">
    <h2 class="slicer-page-name" id="slicer-fill-title" tabindex="-1">${panelTitle(view)}</h2>
    <p class="slicer-page-caption slicer-page-arrange-line">${context(plate, selected)}</p>
    ${
      view.kind === "preview"
        ? fillSummary(view, plate.items)
        : html`
      <p class="slicer-page-arrange-line" role="status">${view.kind === "notice" ? view.detail : "Checking available space…"}</p>`
    }
    <p class="slicer-page-caption slicer-page-arrange-line">${
      view.kind === "notice" && view.withoutReference ? "No printable area was checked." : referenceLabel()
    }</p>
    <div class="slicer-page-plate-dialog-actions">
      <button type="button" data-action="secondary" @click=${close}>${view.kind === "notice" ? "Back" : "Cancel"}</button>
      ${view.kind === "preview" ? html`<button type="button" data-action="primary" @click=${add}>Add ${copies(view.draft.count)}</button>` : nothing}
    </div>
  </section>`;
}
