import { html, nothing } from "lit";
import { MAX_FORMULA_LENGTH } from "../../design/formula/tokens";
import { profileIssue } from "../../engine/profile";
import { outlineIssues } from "./line-workspace";
import type { pathActions } from "./path-actions";
import { canClosePath, canPlace, type PathDraft, type PathField, resolved } from "./path-draft";
import { limitReached, pathPlacement } from "./path-placement";
import { positionStart, startCursor } from "./sketch-cursor";
import { sketchSheet } from "./sketch-sheet";

type Actions = ReturnType<typeof pathActions>;
const names = {
  x: "Center X",
  y: "Center Y",
  radius: "Radius",
  start: "Start angle",
  sweep: "Sweep",
  length: "Length",
  angle: "Angle",
};
const fields = { arc: ["radius", "start", "sweep"], line: ["length", "angle"], center: ["x", "y"] } as const;
const heading = (draft: PathDraft) => (draft.tool === "arc" ? "Center arc" : "Line");

function field(draft: PathDraft, name: PathField, actions: Actions) {
  const angle = name === "start" || name === "sweep" || name === "angle";
  const label = draft.tool === "line" && (name === "x" || name === "y") ? `Start ${name.toUpperCase()}` : names[name];
  return html`<label class="cad-editor-inspection-field">${label}
    <input class="cad-editor-inspection-input" id=${`cad-path-${name}`} type="text" autocomplete="off"
      maxlength=${MAX_FORMULA_LENGTH} placeholder=${angle ? "deg" : draft.base.design.units}
      .value=${draft.fields[name] ?? ""}
      @input=${({ currentTarget }: Event) => {
        if (currentTarget instanceof HTMLInputElement) actions.field(name, currentTarget.value);
      }}>
  </label>`;
}

function hint(draft: PathDraft) {
  if (draft.pending) return "Finishing sketch…";
  if (draft.edit) return "Change the arc’s values, then update it. Finish sketch saves the changes.";
  if (draft.input.close) return "The outline is closed.";
  if (limitReached(draft)) return "This chain has reached the segment limit.";
  if (!draft.input.x)
    return "Pick the first point or enter its exact coordinates. On the canvas, use the arrows, then Enter.";
  if (draft.tool === "line") return "Pick the next endpoint, or enter a length and angle.";
  if (draft.radial) return "Pick the endpoint or enter a sweep. Positive sweeps go counterclockwise.";
  if (draft.input.segments.length)
    return "Pick the center of the next arc, or enter its radius, start angle, and sweep.";
  return "Pick the start point, or enter the radius, start angle, and sweep.";
}

function arcEdits(draft: PathDraft, actions: Actions) {
  const arcs = draft.input.segments.filter(({ kind }) => kind === "arc");
  return arcs.length
    ? html`<div class="cad-editor-sketch-actions" role="group" aria-label="Edit arcs">
    ${arcs.map(
      ({ id }, at) => html`<button type="button" class="chip" aria-pressed=${draft.edit === id}
      ?disabled=${draft.pending} @click=${() => actions.edit(id)}>Edit arc ${at + 1}</button>`,
    )}
  </div>`
    : nothing;
}

function placement(draft: PathDraft, actions: Actions) {
  if (!draft.input.x)
    return html`
    <div class="cad-editor-sketch-fields">${field(draft, "x", actions)}${field(draft, "y", actions)}</div>
    <button type="submit" data-action="primary">${draft.tool === "arc" ? "Use center" : "Use start"}</button>`;
  const names = draft.fields.x !== undefined ? [...fields.center, ...fields.arc] : fields[draft.tool];
  return html`
    <div class="cad-editor-sketch-fields">${names.map((name) => field(draft, name, actions))}</div>
    <div class="cad-editor-sketch-actions">
      <button type="submit" data-action="primary">${draft.edit ? "Update arc" : draft.tool === "arc" ? "Place arc" : "Place line"}</button>
      <button type="button" data-action="secondary" @click=${actions.cancel}>Cancel</button>
    </div>`;
}

export function pathWorkspace(draft: PathDraft, actions: Actions) {
  const shape = resolved(draft);
  const closing = !!shape && canClosePath(draft);
  return html`<div class="cad-editor-sketch-workspace">
    ${pathCard(draft, actions, shape, closing)}
    <div class="cad-editor-sketch-drawing">${pathCanvas(draft, actions, shape, closing)}</div>
  </div>`;
}

function pathCard(draft: PathDraft, actions: Actions, shape: ReturnType<typeof resolved>, closing: boolean) {
  const { input } = draft;
  const issue = shape && input.segments.length ? profileIssue(shape) : undefined;
  return html`<form class="cad-editor-sketch-card" aria-label=${heading(draft)}
      @submit=${(event: SubmitEvent) => {
        event.preventDefault();
        actions.place();
      }}>
      <h2 class="cad-editor-sketch-title">${heading(draft)}</h2>
      <p id="cad-line-hint" class="cad-editor-sketch-note">${hint(draft)}</p>
      ${issue ? html`<p role="status" class="cad-editor-sketch-note" data-outline=${issue}>${outlineIssues[issue]}</p>` : nothing}
      ${canPlace(draft) ? placement(draft, actions) : nothing}
      ${draft.issue ? html`<p role="alert" class="cad-editor-sketch-error">${draft.issue}</p>` : nothing}
      ${arcEdits(draft, actions)}
      ${finishControls(draft, actions, closing)}
    </form>`;
}

function finishControls(draft: PathDraft, actions: Actions, closing: boolean) {
  if (!draft.input.segments.length) return nothing;
  return html`<div class="cad-editor-sketch-actions">
    ${closing ? html`<button type="button" data-action="secondary" @click=${actions.close}>Close with a line</button>` : nothing}
    <button type="button" class="cad-editor-sketch-confirm" data-action="primary"
      ?disabled=${draft.pending || !!draft.edit} @click=${actions.finish}>Finish sketch</button>
  </div>`;
}

function pathCanvas(draft: PathDraft, actions: Actions, shape: ReturnType<typeof resolved>, closing: boolean) {
  const { input, area } = draft;
  const preview = canPlace(draft) ? pathPlacement(draft, draft.hover)?.curve : undefined;
  const findingStart = !input.x;
  return sketchSheet({
    area,
    plane: input.plane,
    face: !!input.face,
    guide: draft.outline?.path,
    shape,
    corner: findingStart ? startCursor(draft) : (shape?.curves.at(-1)?.to ?? (shape && [shape.x, shape.y])),
    pending: false,
    previewLine: preview,
    close: closing ? actions.close : undefined,
    keyboard: findingStart ? (event) => positionStart(draft, actions, event) : undefined,
    sizeOnRelease: false,
    click: actions.pick,
    move: actions.hover,
  });
}
