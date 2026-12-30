import { html, nothing } from "lit";
import { live } from "lit/directives/live.js";
import { readSketch } from "../../sketch/sketch";
import type { ProjectionActions } from "./projection-actions";
import { linkNames, offered, type ProjectionDraft } from "./projection-draft";
import type { ProjectedCurve } from "./projection-lines";
import { linkedCurves } from "./projection-source";
import { unitInput } from "./sketch-input";
import { sketchSheet } from "./sketch-sheet";

export function projectionTool(start: () => void) {
  return html`<button type="button" class="chip cad-sketch-projection" @click=${start}>Project edge</button>`;
}

const about =
  "Pick a model edge on the canvas, or choose one here. A projected edge is a guide that follows the model, and is never part of the outline.";
const none =
  "No model edge is left to project onto this plane. Only straight edges, and circles that face the plane, can be projected.";

function choice(mode: ProjectionDraft, choose: ProjectionActions["choose"]) {
  const edges = offered(mode);
  if (!edges.length) return html`<p class="cad-editor-sketch-note">${none}</p>`;
  const change = ({ currentTarget }: Event) => {
    if (currentTarget instanceof HTMLSelectElement) choose(currentTarget.selectedIndex);
  };
  return html`<label class="cad-editor-inspection-field">Model edge
    <select class="cad-editor-inspection-input" id="cad-projection-edge" @change=${change}>
      ${edges.map(({ label }, at) => html`<option .selected=${live(at === mode.chosen)}>${label}</option>`)}
    </select>
  </label>`;
}

function links(mode: ProjectionDraft, remove: ProjectionActions["remove"]) {
  if (!mode.links.length) return nothing;
  const names = linkNames(mode);
  return html`<ul class="cad-editor-sketch-projections" aria-label="Projected edges">
    ${mode.links.map(
      ({ id }, at) => html`<li class="cad-editor-sketch-projection-link">
        <span>${names[at] ?? "An edge that is not on the model in view"}</span>
        <button type="button" class="chip" @click=${() => remove(id)}>Remove projected edge ${at + 1}</button>
      </li>`,
    )}
  </ul>`;
}

function curves(mode: ProjectionDraft): readonly ProjectedCurve[] {
  const kept = linkedCurves(mode.draft, mode.links).flatMap((curve) =>
    curve ? [{ curve, state: "linked" as const }] : [],
  );
  const open = offered(mode).map(
    ({ curve }, at) => ({ curve, state: at === mode.chosen ? "chosen" : "offered" }) as const,
  );
  return [...open, ...kept];
}

export function projectionWorkspace(mode: ProjectionDraft, actions: ProjectionActions) {
  const { draft, issue } = mode;
  const { design } = draft.base;
  const input = draft.phase === "draw" ? unitInput(draft.input, design.units) : draft.input;
  return html`<div class="cad-editor-sketch-workspace">
    <form class="cad-editor-sketch-card" aria-label="Project edges" @submit=${actions.project}>
      <h2 class="cad-editor-sketch-title">Project edges</h2>
      <p class="cad-editor-sketch-note">${about}</p>
      ${choice(mode, actions.choose)}
      ${links(mode, actions.remove)}
      ${issue ? html`<p class="cad-editor-sketch-error" role="alert">${issue}</p>` : nothing}
      <div class="cad-editor-sketch-actions">
        <button type="submit" data-action="primary" ?disabled=${!offered(mode).length}>Project edge</button>
        <button type="button" class="cad-projection-done" data-action="secondary" @click=${actions.done}>Done</button>
      </div>
    </form>
    <div class="cad-editor-sketch-drawing">${sketchSheet({
      area: mode.area,
      plane: input.plane,
      face: !!input.face,
      moved: !!input.placement,
      guide: draft.outline?.path,
      shape: readSketch(input, design),
      projected: curves(mode),
      corner: undefined,
      pending: false,
      sizeOnRelease: false,
      click: actions.click,
      move: () => {},
    })}</div>
  </div>`;
}
