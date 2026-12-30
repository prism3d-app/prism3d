import { html, nothing } from "lit";
import { MAX_FORMULA_LENGTH } from "../../design/formula/tokens";
import { CONSTRUCTION_FIELDS } from "../../sketch/construction";
import { readSketch } from "../../sketch/sketch";
import type { ConstructionActions } from "./construction-actions";
import { type ConstructionDraft, type ConstructionField, placedCurves, previewCurve } from "./construction-draft";
import { projectedOf } from "./projection-source";
import { unitInput } from "./sketch-input";
import { sketchSheet } from "./sketch-sheet";

const labels = { startX: "Start X", startY: "Start Y", endX: "End X", endY: "End Y" } as const;

export function constructionTool(start: () => void) {
  return html`<button type="button" class="chip cad-sketch-construction" @click=${start}>Construction line</button>`;
}

function edits({ lines, editing }: ConstructionDraft, edit: ConstructionActions["edit"]) {
  if (!lines.length) return nothing;
  return html`<div class="cad-editor-sketch-actions" role="group" aria-label="Edit construction lines">
    ${lines.map(
      ({ id }, at) => html`<button type="button" class="chip" aria-pressed=${id === editing}
        @click=${() => edit(id)}>Edit construction line ${at + 1}</button>`,
    )}
  </div>`;
}

function hint({ fields, editing }: ConstructionDraft) {
  if (editing) return "Change where this construction line starts and ends, or remove it.";
  return fields.startX && fields.startY && !fields.endX
    ? "Pick where the construction line ends, or enter its end."
    : "Pick a start and an end, or enter exact positions. A construction line is a guide and is never part of the outline.";
}

export function constructionWorkspace(mode: ConstructionDraft, actions: ConstructionActions) {
  const { draft, fields, editing, issue } = mode;
  const { design } = draft.base;
  const input = draft.phase === "draw" ? unitInput(draft.input, design.units) : draft.input;
  const { construction: _, ...drawn } = input;
  const change = (field: ConstructionField, { currentTarget }: Event) => {
    if (currentTarget instanceof HTMLInputElement) actions.input(field, currentTarget.value);
  };
  const verb = editing ? "Update" : "Place";
  return html`<div class="cad-editor-sketch-workspace">
    <form class="cad-editor-sketch-card" aria-label="Construction line" @submit=${actions.place}>
      <h2 class="cad-editor-sketch-title">Construction line</h2>
      <p class="cad-editor-sketch-note">${hint(mode)}</p>
      <div class="cad-editor-sketch-fields">
        ${CONSTRUCTION_FIELDS.map(
          (field) => html`<label class="cad-editor-inspection-field">${labels[field]}
            <input class="cad-editor-inspection-input" id=${`cad-construction-${field}`} type="text"
              autocomplete="off" maxlength=${MAX_FORMULA_LENGTH} placeholder=${design.units}
              .value=${fields[field]} @input=${(event: Event) => change(field, event)}>
          </label>`,
        )}
      </div>
      ${edits(mode, actions.edit)}
      ${issue ? html`<p class="cad-editor-sketch-error" role="alert">${issue}</p>` : nothing}
      <div class="cad-editor-sketch-actions">
        <button type="submit" data-action="primary">${verb} construction line</button>
        ${
          editing
            ? html`<button type="button" data-action="secondary" @click=${actions.remove}>Remove construction line</button>`
            : nothing
        }
        <button type="button" class="cad-construction-done" data-action="secondary" @click=${actions.done}>Done</button>
      </div>
    </form>
    <div class="cad-editor-sketch-drawing">${sketchSheet({
      area: draft.area,
      plane: input.plane,
      face: !!input.face,
      moved: !!input.placement,
      guide: draft.outline?.path,
      shape: readSketch(drawn, design),
      construction: placedCurves(mode),
      projected: projectedOf(draft),
      constructionPreview: previewCurve(mode),
      corner: undefined,
      pending: false,
      sizeOnRelease: false,
      click: actions.click,
      move: actions.move,
    })}</div>
  </div>`;
}
