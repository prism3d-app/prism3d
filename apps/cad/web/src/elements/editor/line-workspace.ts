import { html, nothing } from "lit";
import { MAX_FORMULA_LENGTH } from "../../design/formula/tokens";
import { type ProfileIssue, profileIssue } from "../../engine/profile";
import { guidesOf } from "./construction-guides";
import type { AxisActions } from "./line-constraints";
import { canExtend, type LineDraft, type LineField, lineIn, nextLine } from "./line-draft";
import { placedAxes, suggestLine, unsolvedRelations } from "./line-suggestions";
import { projectedOf } from "./projection-source";
import { positionStart, startCursor } from "./sketch-cursor";
import type { Corner } from "./sketch-input";
import { sketchSheet } from "./sketch-sheet";

export const outlineIssues: Record<ProfileIssue, string> = {
  open: "Two endpoints are not joined. An open outline can be saved, but cannot make a solid.",
  crossing: "The lines cross or touch away from their ends. This outline cannot make a solid.",
  degenerate: "The lines overlap, collapse, or do not enclose an area. This outline cannot make a solid.",
};

interface Actions extends AxisActions {
  input(field: LineField, value: string): void;
  pick(point: Corner, shiftKey?: boolean): void;
  hover(point: Corner | undefined): void;
  cursor(point: Corner): void;
  place(): void;
  close(): void;
  finish(): void;
  cancel(): void;
}

type Preview = NonNullable<ReturnType<typeof nextLine>>["curve"] | undefined;

function sizing(draft: LineDraft, actions: Actions, preview: Preview) {
  return html`
    <div class="cad-editor-sketch-fields">
      <label class="cad-editor-inspection-field">Length
        ${field(draft, actions, "length", draft.base.design.units)}
      </label>
      <label class="cad-editor-inspection-field">Angle
        ${field(draft, actions, "angle", draft.hover ? "Auto" : "Auto · 0°")}
      </label>
    </div>
    <div class="cad-editor-sketch-actions">
      <button type="submit" data-action="primary">Place line</button>
      <button type="button" data-action="secondary" @click=${actions.cancel}>Cancel</button>
    </div>
    ${suggestLine(draft, preview, actions)}`;
}

function field(draft: LineDraft, actions: Actions, name: LineField, placeholder: string) {
  return html`<input class="cad-editor-inspection-input" id=${`cad-line-${name}`} type="text"
    autocomplete="off" maxlength=${MAX_FORMULA_LENGTH} placeholder=${placeholder} .value=${draft.fields[name]}
    @input=${({ currentTarget }: Event) => {
      if (currentTarget instanceof HTMLInputElement) actions.input(name, currentTarget.value);
    }}>`;
}

export function lineWorkspace(draft: LineDraft, actions: Actions) {
  const { input, area } = draft;
  const line = lineIn(draft);
  const preview = nextLine(draft, line, draft.hover)?.curve;
  const findingStart = !input.x;
  const closable = canClose(draft, line);
  return html`<div class="cad-editor-sketch-workspace">
    ${lineCard(draft, actions, line, preview)}
    <div class="cad-editor-sketch-drawing">
      ${sketchSheet({
        area,
        plane: input.plane,
        face: !!input.face,
        moved: !!input.placement,
        construction: guidesOf(draft),
        projected: projectedOf(draft),
        guide: draft.outline?.path,
        shape: line,
        corner: findingStart ? startCursor(draft) : (line?.curves.at(-1)?.to ?? (line && [line.x, line.y])),
        pending: false,
        previewLine: preview,
        suggestUnits: draft.suggestionsOff ? undefined : draft.base.design.units,
        close: closable ? actions.close : undefined,
        keyboard: findingStart ? (event) => positionStart(draft, actions, event) : undefined,
        sizeOnRelease: false,
        click: (point, _, shiftKey) => actions.pick(point, shiftKey),
        move: actions.hover,
      })}
    </div>
  </div>`;
}

function canClose(draft: LineDraft, line: ReturnType<typeof lineIn>) {
  return !draft.pending && !!line?.open && draft.input.segments.length >= 2;
}

function lineHint(draft: LineDraft) {
  if (draft.pending) return "Finishing sketch…";
  if (!draft.input.x) return "Pick the start point. On the canvas, use the arrow keys, then Enter.";
  if (canExtend(draft)) return "Pick the next point, or type a length and angle.";
  return draft.input.close ? "The outline is closed." : "This chain has reached the line limit.";
}

function lineCard(draft: LineDraft, actions: Actions, line: ReturnType<typeof lineIn>, preview: Preview) {
  const placed = draft.input.segments.length > 0;
  const status = placed && line ? profileIssue(line) : undefined;
  return html`<form class="cad-editor-sketch-card" aria-label="Line" @submit=${(event: SubmitEvent) => {
    event.preventDefault();
    actions.place();
  }}>
    <h2 class="cad-editor-sketch-title">${lineTitle(status, !!preview)}</h2>
    <p id="cad-line-hint" class="cad-editor-sketch-note">${lineHint(draft)}</p>
    ${status ? html`<p class="cad-editor-sketch-note" role="status" data-outline=${status}>${outlineIssues[status]}</p>` : nothing}
    ${canExtend(draft) && line ? sizing(draft, actions, preview) : nothing}
    ${draft.issue ? html`<p class="cad-editor-sketch-error" role="alert">${draft.issue}</p>` : nothing}
    ${placed ? finishActions(draft, actions, canClose(draft, line)) : nothing}
    ${line ? nothing : unsolvedRelations(draft.input, actions)}
    ${placedAxes(draft.input.segments, actions)}
  </form>`;
}

const lineTitle = (status: ProfileIssue | undefined, preview: boolean) =>
  status === "open" && !preview ? "Open outline · Line" : "Line";

function finishActions(draft: LineDraft, actions: Actions, closable: boolean) {
  return html`<div class="cad-editor-sketch-actions">
    ${closable ? html`<button type="button" data-action="secondary" @click=${actions.close}>Close with a line</button>` : nothing}
    <button class="cad-editor-sketch-confirm" type="button" data-action="primary" ?disabled=${draft.pending}
      @click=${actions.finish}>Finish sketch</button>
  </div>`;
}
