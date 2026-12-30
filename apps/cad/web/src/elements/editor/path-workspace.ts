import { html, nothing } from "lit";
import { MAX_FORMULA_LENGTH } from "../../design/formula/tokens";
import { profileIssue } from "../../engine/profile";
import { BEZIER_FIELDS } from "../../sketch/path";
import { guidesOf } from "./construction-guides";
import { placedConstraints, suggestLine } from "./line-suggestions";
import { outlineIssues } from "./line-workspace";
import { linkedArcFields } from "./link-fields";
import type { pathActions } from "./path-actions";
import { canClosePath, canPlace, type PathDraft, type PathField, resolved } from "./path-draft";
import { limitReached, pathPlacement } from "./path-placement";
import { projectedOf } from "./projection-source";
import { positionStart, startCursor } from "./sketch-cursor";
import { type Segment, sketchSheet } from "./sketch-sheet";

type Actions = ReturnType<typeof pathActions>;
const names = {
  x: "Center X",
  y: "Center Y",
  radius: "Radius",
  start: "Start angle",
  sweep: "Sweep",
  length: "Length",
  angle: "Angle",
  startHandleX: "First handle X",
  startHandleY: "First handle Y",
  endHandleX: "Second handle X",
  endHandleY: "Second handle Y",
  endX: "End X",
  endY: "End Y",
};
const anchor = ["x", "y"] as const;
const fields = { arc: ["radius", "start", "sweep"], line: ["length", "angle"], bezier: BEZIER_FIELDS } as const;
const headings = { arc: "Center arc", line: "Line", bezier: "Bézier curve" } as const;
const kinds = { arc: "arc", line: "line", bezier: "curve" } as const;
const heading = (draft: PathDraft) => headings[draft.tool];

function field(draft: PathDraft, name: PathField, actions: Actions, linked?: string) {
  const angle = name === "start" || name === "sweep" || name === "angle";
  const label = draft.tool !== "arc" && (name === "x" || name === "y") ? `Start ${name.toUpperCase()}` : names[name];
  return html`<label class="cad-editor-inspection-field">${label}
    <input class="cad-editor-inspection-input" id=${`cad-path-${name}`} type="text" autocomplete="off"
      maxlength=${MAX_FORMULA_LENGTH} placeholder=${angle ? "deg" : draft.base.design.units}
      ?disabled=${linked !== undefined} .value=${linked ?? draft.fields[name] ?? ""}
      @input=${({ currentTarget }: Event) => {
        if (currentTarget instanceof HTMLInputElement) actions.field(name, currentTarget.value);
      }}>
  </label>`;
}

function hint(draft: PathDraft) {
  if (draft.pending) return "Finishing sketch…";
  if (draft.edit) return `Change the ${kinds[draft.tool]}’s values, then update it. Finish sketch saves the changes.`;
  if (draft.input.close) return "The outline is closed.";
  if (limitReached(draft)) return "This chain has reached the segment limit.";
  if (!draft.input.x)
    return "Pick the first point or enter its exact coordinates. On the canvas, use the arrows, then Enter.";
  if (draft.tool === "line") return "Pick the next endpoint, or enter a length and angle.";
  if (draft.tool === "bezier")
    return "Pick the first handle, the second handle, then the end. Or enter their exact positions.";
  if (draft.radial) return "Pick the endpoint or enter a sweep. Positive sweeps go counterclockwise.";
  if (draft.input.segments.length)
    return "Pick the center of the next arc, or enter its radius, start angle, and sweep.";
  return "Pick the start point, or enter the radius, start angle, and sweep.";
}

function curveEdits(draft: PathDraft, actions: Actions, kind: "arc" | "bezier") {
  const curves = draft.input.segments.filter((segment) => segment.kind === kind);
  return curves.length
    ? html`<div class="cad-editor-sketch-actions" role="group" aria-label=${`Edit ${kinds[kind]}s`}>
    ${curves.map(
      ({ id }, at) => html`<button type="button" class="chip" aria-pressed=${draft.edit === id}
      ?disabled=${draft.pending} @click=${() => actions.edit(id)}>Edit ${kinds[kind]} ${at + 1}</button>`,
    )}
  </div>`
    : nothing;
}

function placement(
  draft: PathDraft,
  actions: Actions,
  preview: Segment | undefined,
  shape: ReturnType<typeof resolved>,
) {
  if (!draft.input.x)
    return html`
    <div class="cad-editor-sketch-fields">${field(draft, "x", actions)}${field(draft, "y", actions)}</div>
    <button type="submit" data-action="primary">${draft.tool === "arc" ? "Use center" : "Use start"}</button>`;
  const names = draft.fields.x !== undefined ? [...anchor, ...fields[draft.tool]] : fields[draft.tool];
  const linked = linkedArcFields(draft, shape);
  return html`
    <div class="cad-editor-sketch-fields">${names.map((name) => field(draft, name, actions, linked[name]))}</div>
    <div class="cad-editor-sketch-actions">
      <button type="submit" data-action="primary">${draft.edit ? "Update" : "Place"} ${kinds[draft.tool]}</button>
      <button type="button" data-action="secondary" @click=${actions.cancel}>Cancel</button>
    </div>
    ${draft.tool === "line" ? suggestLine(draft, preview, actions) : nothing}`;
}

export function pathWorkspace(draft: PathDraft, actions: Actions) {
  const shape = resolved(draft);
  const closing = !!shape && canClosePath(draft);
  const preview = canPlace(draft) ? pathPlacement(draft, draft.hover)?.curve : undefined;
  return html`<div class="cad-editor-sketch-workspace">
    ${pathCard(draft, actions, shape, closing, preview)}
    <div class="cad-editor-sketch-drawing">${pathCanvas(draft, actions, shape, closing, preview)}</div>
  </div>`;
}

function pathCard(
  draft: PathDraft,
  actions: Actions,
  shape: ReturnType<typeof resolved>,
  closing: boolean,
  preview: Segment | undefined,
) {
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
      ${canPlace(draft) ? placement(draft, actions, preview, shape) : nothing}
      ${draft.issue ? html`<p role="alert" class="cad-editor-sketch-error">${draft.issue}</p>` : nothing}
      ${curveEdits(draft, actions, "arc")}${curveEdits(draft, actions, "bezier")}
      ${finishControls(draft, actions, closing)}
      ${placedConstraints(input, actions, !!shape)}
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

/** Show the control polygon of the curve being placed or changed. */
function handlesOf(draft: PathDraft, shape: ReturnType<typeof resolved>, preview: Segment | undefined) {
  const curve = draft.edit ? shape?.curves.find(({ item }) => item === draft.edit) : preview;
  return curve?.kind === "bezier" ? curve : undefined;
}

function pathCanvas(
  draft: PathDraft,
  actions: Actions,
  shape: ReturnType<typeof resolved>,
  closing: boolean,
  preview: Segment | undefined,
) {
  const { input, area } = draft;
  const findingStart = !input.x;
  return sketchSheet({
    area,
    plane: input.plane,
    face: !!input.face,
    moved: !!input.placement,
    construction: guidesOf(draft),
    projected: projectedOf(draft),
    guide: draft.outline?.path,
    shape,
    corner: findingStart ? startCursor(draft) : (shape?.curves.at(-1)?.to ?? (shape && [shape.x, shape.y])),
    pending: false,
    previewLine: preview,
    suggestUnits: draft.suggestionsOff ? undefined : draft.base.design.units,
    handles: handlesOf(draft, shape, preview),
    close: closing ? actions.close : undefined,
    keyboard: findingStart ? (event) => positionStart(draft, actions, event) : undefined,
    sizeOnRelease: false,
    click: (point, _, shiftKey) => actions.pick(point, shiftKey),
    move: actions.hover,
  });
}
