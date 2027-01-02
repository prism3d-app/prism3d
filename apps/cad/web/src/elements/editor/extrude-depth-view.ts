import type { Sight } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing, svg } from "lit";
import { MAX_FORMULA_LENGTH } from "../../design/formula/tokens";
import type { DepthHandles } from "./extrude-depth-handles";
import { canChooseSides, type Depth, reverseCut } from "./extrude-draft";
import { depthFieldId, depthOf, type Side } from "./extrude-extent";
import { extrusionGuide } from "./extrude-geometry";
import { sizeIn } from "./sketch-input";

const outline = (guide: ReturnType<typeof extrusionGuide>) => svg`
  ${guide.sides.map((points) => svg`<polyline class="cad-editor-extrude-outline" data-preview points=${points} />`)}
  <polygon class="cad-editor-extrude-outline" data-preview points=${guide.top} />`;

function separateHandles(
  first: ReturnType<typeof extrusionGuide>["handle"],
  second: ReturnType<typeof extrusionGuide>["handle"],
) {
  if (Math.hypot(first.x - second.x, first.y - second.y) >= 28) return [first, second] as const;
  return [
    { ...first, x: first.x - 22 },
    { ...second, x: second.x + 22 },
  ] as const;
}

function guidesOf(draft: Depth, sight: Sight) {
  const depth = depthOf(draft) ?? 0;
  const opposite = depthOf(draft, "opposite") ?? 0;
  const first = extrusionGuide(draft.shape, depth, sight, reverseCut(draft));
  const second = draft.opposite !== undefined ? extrusionGuide(draft.shape, opposite, sight, true) : undefined;
  const [front, back] = second ? separateHandles(first.handle, second.handle) : [first.handle, undefined];
  return { depth, opposite, first, second, front, back };
}

function outlines({ first, second }: ReturnType<typeof guidesOf>) {
  return svg`<svg class="cad-editor-extrude-guide" aria-hidden="true">
    <polygon class="cad-editor-extrude-outline" points=${first.base} />
    ${outline(first)} ${second ? outline(second) : nothing}
  </svg>`;
}

export function depthPreview(view: ViewportView | undefined, draft: Depth, handles: DepthHandles, submit: () => void) {
  if (draft.end) return nothing;
  const canvas = view?.querySelector("canvas");
  const sight = view?.sight;
  if (!canvas || !sight) return nothing;
  const { clientWidth: width, clientHeight: height } = canvas;
  const guides = guidesOf(draft, sight);
  const { depth, opposite, front, back } = guides;
  const title = draft.target ? "Drag to set depth; release to cut" : undefined;
  return html`
    ${draft.target ? nothing : outlines(guides)}
    ${handles.first.render(front, depth, width, height, !!draft.committing, submit, title, back ? "Side 1" : undefined)}
    ${back ? handles.second.render(back, opposite, width, height, !!draft.committing, submit, title, "Side 2") : nothing}
  `;
}

export function sideChoice(draft: Depth, choose: (two: boolean) => void) {
  if (!canChooseSides(draft)) return nothing;
  return html`<div class="cad-editor-extrude-results" role="group" aria-label="Fixed distance sides">
    ${sideButton(draft, "One side", false, choose)} ${sideButton(draft, "Two sides", true, choose)}
  </div>`;
}

function sideButton(draft: Depth, label: string, two: boolean, choose: (two: boolean) => void) {
  return html`<button type="button" class="chip cad-editor-extrude-result" ?disabled=${!!draft.committing}
    aria-pressed=${(draft.opposite !== undefined) === two} @click=${() => choose(two)}>${label}</button>`;
}

interface DepthEntry {
  readonly move: (text: string, side: Side) => void;
  readonly leave: (event: FocusEvent) => void;
}

const names = { text: "Side 1 distance", opposite: "Side 2 distance" } as const;

export function depthField(draft: Depth, side: Side, warn: boolean, { move, leave }: DepthEntry) {
  const two = draft.opposite !== undefined;
  const invalid = warn && (!two || depthOf(draft, side) === undefined);
  return html`<label class="cad-editor-inspection-field">${two ? names[side] : "Depth"}
    <input id=${depthFieldId(side)} class="cad-editor-inspection-input" type="text" autocomplete="off"
      maxlength=${MAX_FORMULA_LENGTH} placeholder=${draft.base.design.units} .value=${draft[side] ?? ""}
      ?disabled=${!!draft.committing} aria-invalid=${invalid}
      aria-describedby=${invalid ? "cad-depth-error cad-depth-hint" : "cad-depth-hint"}
      @blur=${leave} @input=${(event: Event) => {
        if (event.currentTarget instanceof HTMLInputElement) move(event.currentTarget.value, side);
      }}>
  </label>`;
}

export function twoSideHint(draft: Depth, cancel: () => void) {
  const depth = depthOf(draft);
  const opposite = depthOf(draft, "opposite");
  const { units } = draft.base.design;
  return html`
    <p class="cad-editor-inspection-note" id="cad-depth-hint">
      ${
        depth === undefined || opposite === undefined
          ? "Enter a value, size name or formula for each side."
          : `Side 1: ${sizeIn(depth, units)} · Side 2: ${sizeIn(opposite, units)}.`
      }
      Press Enter or release either handle to apply. Esc cancels.
    </p>
    <button type="submit" data-action="primary" ?disabled=${!!draft.committing}>
      ${draft.step ? "Update step" : draft.target ? "Cut two sides" : "Extrude two sides"}
    </button>
    <button type="button" data-action="secondary" @click=${cancel} ?disabled=${!!draft.committing}>Cancel</button>`;
}
