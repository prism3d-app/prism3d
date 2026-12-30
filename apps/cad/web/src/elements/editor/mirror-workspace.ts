import { html, nothing } from "lit";
import { live } from "lit/directives/live.js";
import type { LineCurve } from "../../engine/profile";
import { readSketch } from "../../sketch/sketch";
import { guidesOf } from "./construction-guides";
import type { MirrorActions } from "./mirror-actions";
import { joinIssue, type Mirror, type MirrorDraft, mirrorOf, type Outcome, type Reason } from "./mirror-draft";
import { areaWith } from "./projection-pick";
import { projectedOf } from "./projection-source";
import { sketchSheet } from "./sketch-sheet";

export function mirrorTool(start: () => void) {
  return html`<button type="button" class="chip cad-sketch-mirror" @click=${start}>Mirror</button>`;
}

const about =
  "Draw this outline again as its mirror image across a straight line. Choose the line here, or pick it on the canvas. The dashed outline shows the result before anything changes.";
const reasons: Readonly<Record<Reason, string>> = {
  closed: "Only an open chain of lines and curves can be joined to its mirror image.",
  apart: "Neither end of this chain is on the mirror line, so the chain and its mirror image would not meet.",
  crossing: "This chain and its mirror image would touch or cross somewhere other than where they join.",
  kind: "A saved chain of lines stays a chain of lines, so it can’t be joined to a mirror image with rounded corners.",
  unusable: "This mirror image can’t be drawn as a sketch.",
};

/** What applying would do, or why there is nothing to apply. */
function effect(mode: MirrorDraft, outcome: Outcome) {
  if (!outcome.ok) return reasons[outcome.reason];
  if (mode.result === "new")
    return "This sketch stays as it is and is saved, and the dashed outline is added as a new sketch on the same plane. The mirror image’s sizes are saved as numbers.";
  const closes = outcome.closes ? " Both ends are on the mirror line, so the chain is closed." : "";
  return `The dashed part is added to this chain, and what you drew stays as it is.${closes} Nothing is saved until you finish the sketch.`;
}

/** The chosen mirror on the sheet. An axis is drawn right across it. */
function drawnMirror({ curve, point, along: [dx, dy] }: Mirror, [x, y, width, height]: MirrorDraft["draft"]["area"]) {
  if (curve) return curve;
  const far = Math.abs(x) + Math.abs(y) + width + height;
  const line: LineCurve = {
    kind: "line",
    item: "mirror",
    from: [point[0] - dx * far, point[1] - dy * far],
    to: [point[0] + dx * far, point[1] + dy * far],
  };
  return line;
}

function fields(mode: MirrorDraft, actions: MirrorActions) {
  const blocked = mode.result === "new" ? joinIssue(mode) : undefined;
  const picked = (pick: (at: number) => void) => (event: Event) => {
    if (event.currentTarget instanceof HTMLSelectElement) pick(event.currentTarget.selectedIndex);
  };
  return html`<div class="cad-editor-sketch-fields">
    <label class="cad-editor-inspection-field">Mirror line
      <select class="cad-editor-inspection-input" id="cad-mirror-line" @change=${picked(actions.choose)}>
        ${mode.mirrors.map(({ label }, at) => html`<option .selected=${live(at === mode.chosen)}>${label}</option>`)}
      </select>
    </label>
    <label class="cad-editor-inspection-field">Result
      <select class="cad-editor-inspection-input" id="cad-mirror-result"
        @change=${picked((at) => actions.result(at === 1 ? "join" : "new"))}>
        <option .selected=${live(mode.result === "new")}>Add as a new sketch</option>
        <option .selected=${live(mode.result === "join")} ?disabled=${!!blocked}>Join to this chain</option>
      </select>
    </label>
  </div>
  ${blocked ? html`<p class="cad-editor-sketch-note" id="cad-mirror-join">${reasons[blocked]}</p>` : nothing}`;
}

export function mirrorWorkspace(mode: MirrorDraft, actions: MirrorActions) {
  const { draft, source, issue, pending, mirrors, chosen } = mode;
  const outcome = mirrorOf(mode);
  const preview = outcome.ok ? outcome.curves : [];
  const area = areaWith(draft.area, preview);
  const mirror = mirrors[chosen];
  return html`<div class="cad-editor-sketch-workspace">
    <form class="cad-editor-sketch-card" aria-label="Mirror" @submit=${actions.apply}>
      <h2 class="cad-editor-sketch-title">Mirror</h2>
      <p class="cad-editor-sketch-note">${about}</p>
      ${fields(mode, actions)}
      <p class="cad-editor-sketch-note" id="cad-mirror-effect" role="status">${effect(mode, outcome)}</p>
      ${issue ? html`<p class="cad-editor-sketch-error" role="alert">${issue}</p>` : nothing}
      <div class="cad-editor-sketch-actions">
        <button type="submit" data-action="primary" ?disabled=${!outcome.ok || !!pending}>Apply mirror</button>
        <button type="button" class="cad-mirror-cancel" data-action="secondary" ?disabled=${!!pending}
          @click=${actions.cancel}>Cancel mirror</button>
      </div>
    </form>
    <div class="cad-editor-sketch-drawing">${sketchSheet({
      area,
      plane: source.plane,
      face: !!source.face,
      moved: !!source.placement,
      guide: draft.outline?.path,
      shape: readSketch(source, draft.base.design),
      construction: guidesOf(draft),
      projected: [
        ...projectedOf(draft),
        ...(mirror ? [{ curve: drawnMirror(mirror, area), state: "chosen" } as const] : []),
        ...preview.map((curve) => ({ curve, state: "preview" }) as const),
      ],
      corner: undefined,
      pending: !!pending,
      sizeOnRelease: false,
      click: actions.click,
      move: () => {},
    })}</div>
  </div>`;
}
