import { html, nothing } from "lit";
import { MAX_FORMULA_LENGTH } from "../../design/formula/tokens";
import { guidesOf } from "./construction-guides";
import { linkNames } from "./link-draft";
import { canMove, moveLabels } from "./move-definition";
import { type MoveActions, type MoveDraft, moveFocus, readyToMove, startMove } from "./move-draft";
import { projectedOf } from "./projection-source";
import { dimensionNames } from "./rectangle-dimensions";
import { sizeIn } from "./sketch-input";
import type { Drawing } from "./sketch-mode";
import { planeAxes, sketchSheet } from "./sketch-sheet";

export function moveTool(draft: Drawing, open: (mode: MoveDraft, focus: string) => void) {
  if (!readyToMove(draft)) return nothing;
  return html`<button type="button" class="chip cad-move-tool" @click=${() => open(startMove(draft), moveFocus)}>Move</button>`;
}

function hint({ source, state }: MoveDraft) {
  const [across, up] = source.face || source.placement ? ["U", "V"] : planeAxes[source.plane];
  switch (state) {
    case "translate":
      return `Position can move in ${across} and ${up}.`;
    case "across":
      return `Position can move in ${across}. A formula fixes ${up}.`;
    case "up":
      return `Position can move in ${up}. A formula fixes ${across}.`;
    case "tangent":
      return "Drag to follow the tangent. Contact must stay on both edges.";
    case "conflict":
      return "This outline cannot be drawn. Cancel and check the sizes and constraints.";
    case "fixed":
      return "The outline cannot move as a whole. Its sizes or directions may still change.";
    case "defined":
      return "No movement remains. Edit a driving dimension or release a constraint first.";
  }
}

function field(mode: MoveDraft, actions: MoveActions, name: "across" | "up") {
  const change = ({ currentTarget }: Event) => {
    if (currentTarget instanceof HTMLInputElement) actions.input(name, currentTarget.value);
  };
  const disabled = mode.state === (name === "across" ? "up" : "across");
  return html`<label class="cad-editor-inspection-field">${name === "across" ? "Across" : "Up"}
    <input class="cad-editor-inspection-input cad-move-field" type="text" autocomplete="off"
      maxlength=${MAX_FORMULA_LENGTH} ?disabled=${disabled} placeholder=${mode.draft.base.design.units}
      .value=${mode.fields[name]} @input=${change}>
  </label>`;
}

function summary({ original, change, draft }: MoveDraft) {
  if (!change || !original) return nothing;
  const { units } = draft.base.design;
  const across = sizeIn(change.shape.x - original.x, units);
  const up = sizeIn(change.shape.y - original.y, units);
  return html`<p class="cad-editor-sketch-note" role="status">Position changed · Across ${across} · Up ${up}. Dimensions preserved.</p>`;
}

function restrictions({ source, draft }: MoveDraft) {
  if (source.shape === "rectangle" && source.anchor)
    return html`<p class="cad-editor-sketch-note">The lower-left corner is anchored at the origin.</p>`;
  const links = source.links?.filter((link) => link.kind !== "equalRadius");
  if (!links?.length) return nothing;
  const steps = new Map(draft.base.design.steps.map((step) => [step.id, step.name]));
  return html`<ul class="cad-editor-sketch-projections" aria-label="Position constraints">
    ${links.map(({ kind, target }) => html`<li>${linkNames[kind]} · ${steps.get(target.step) ?? target.step} · ${target.item}</li>`)}
  </ul>`;
}

function moveCard(mode: MoveDraft, actions: MoveActions) {
  const { state, issue, change } = mode;
  return html`<form class="cad-editor-sketch-card" aria-label="Move sketch" data-definition=${state} @submit=${actions.submit}>
    <h2 class="cad-editor-sketch-title">${moveLabels[state]}</h2>
    <p class="cad-editor-sketch-note">${hint(mode)}</p>
    ${restrictions(mode)}
    ${
      canMove(state)
        ? html`<p class="cad-editor-sketch-note">Drag the outline or enter offsets from its original position. Sizes and constraints stay the same.</p>
      <div class="cad-editor-sketch-fields">${field(mode, actions, "across")}${field(mode, actions, "up")}</div>`
        : nothing
    }
    ${issue ? html`<p class="cad-editor-sketch-error" role="alert" data-conflict=${mode.conflict ?? nothing}>${issue}</p>` : summary(mode)}
    <div class="cad-editor-sketch-actions">
      <button type="submit" data-action="primary" ?disabled=${!change || !!mode.beforeDrag}>Apply move</button>
      <button type="button" data-action="secondary" class="cad-move-cancel" @click=${actions.cancel}>Cancel</button>
      ${change || issue ? html`<button type="button" data-action="text" @click=${actions.reset}>Undo move</button>` : nothing}
    </div>
  </form>`;
}

export function moveWorkspace(mode: MoveDraft, actions: MoveActions) {
  const { draft, original, source, state, change } = mode;
  const { design } = draft.base;
  return html`<div class="cad-editor-sketch-workspace">
    ${moveCard(mode, actions)}
    <div class="cad-editor-sketch-drawing">${sketchSheet({
      area: mode.area,
      plane: source.plane,
      face: !!source.face,
      moved: !!source.placement,
      guide: draft.outline?.path,
      construction: guidesOf(draft),
      projected: [...projectedOf(draft), ...mode.references.map((curve) => ({ curve, state: "offered" as const }))],
      shape: change?.shape ?? original,
      rectangle:
        source.shape === "rectangle"
          ? {
              units: design.units,
              label: moveLabels[state],
              anchored: !!source.anchor,
              ...dimensionNames(source, design),
            }
          : undefined,
      corner: undefined,
      pending: !!change,
      sizeOnRelease: false,
      drag: canMove(state) ? actions.drag : undefined,
      click: () => {},
      move: () => {},
    })}</div>
  </div>`;
}
