import { html, nothing, svg } from "lit";
import type { Units } from "../../design/design";
import type { Curve } from "../../engine/engine";
import type { LineSegment } from "../../sketch/line";
import { type AxisActions, axisNames, type Suggestions, suggestion } from "./line-constraints";
import type { PathInput } from "./path-draft";
import { names } from "./relation-draft";
import { type LineInput, sizeIn } from "./sketch-input";

export function suggestLine(draft: Suggestions, curve: Curve | undefined, actions: AxisActions) {
  return html`<label class="cad-editor-suggest-line">
    <button type="button" class="switch" role="switch" aria-label="Suggest constraints"
      aria-checked=${draft.suggestionsOff ? "false" : "true"} @click=${actions.toggle}></button>
    Suggest constraints
  </label>
  ${offerLine(draft, curve, actions)}`;
}

function offerLine({ suggestionsOff, conflict }: Suggestions, curve: Curve | undefined, actions: AxisActions) {
  if (suggestionsOff)
    return html`<p class="cad-editor-sketch-note">Suggestions are off. Typed dimensions still apply.</p>`;
  if (curve?.kind !== "line") return nothing;
  const offer = suggestion(curve);
  if (!offer) return nothing;
  const name = axisNames[offer.axis];
  return html`
    ${
      conflict
        ? html`<p class="cad-editor-sketch-error" role="alert" data-conflict=${conflict}>
      ${name} conflicts with the typed angle. Clear Angle first or place the line without ${name}.</p>`
        : nothing
    }
    <p class="cad-editor-sketch-note">${name} is suggested. Shift-click to accept, or click to place without it.</p>
    <div class="cad-editor-sketch-actions">
      <button type="button" data-action="secondary" @click=${actions.accept}>Accept ${name} and place</button>
    </div>`;
}

/** A failed rebuild has no selectable curves. Offer removal by authored segment ID instead. */
function unsolvedRelations({ segments, relations }: LineInput | PathInput, actions: AxisActions) {
  if (!relations?.length) return nothing;
  const label = (id: string) => `Line ${segments.findIndex((segment) => segment.id === id) + 1}`;
  return html`<p role="alert" class="cad-editor-sketch-error" data-error="unsolved-relations">
    The sketch cannot be drawn. Check named sizes or remove a constraint.</p>
    ${relations.map(
      (relation) => html`<button type="button" data-action="text"
      @click=${() => actions.removeRelation(relation)}>Remove ${names[relation.kind]} from ${label(relation.first)} and ${label(relation.second)}</button>`,
    )}`;
}

export function placedConstraints(input: LineInput | PathInput, actions: AxisActions, solved: boolean) {
  return html`${solved ? nothing : unsolvedRelations(input, actions)}${placedAxes(input.segments, actions)}`;
}

function placedAxes(segments: readonly (LineSegment<string> | { readonly id: string })[], actions: AxisActions) {
  return segments.map((segment, at) => {
    if (!("axis" in segment) || !segment.axis) return nothing;
    const name = axisNames[segment.axis];
    return html`<div class="cad-editor-sketch-actions">
      <button type="button" class="chip" data-axis=${segment.axis} aria-label=${`Remove ${name} from line ${at + 1}`}
        @click=${() => actions.remove(segment.id)}>Line ${at + 1} · ${name} · Remove</button>
    </div>`;
  });
}

export function lineLabel(curve: Curve | undefined, units: Units | undefined, size: number) {
  if (!units || curve?.kind !== "line") return nothing;
  const offer = suggestion(curve);
  if (!offer) return nothing;
  const {
    from: [x, y],
    to: [u, v],
  } = curve;
  const length = sizeIn(Math.hypot(u - x, v - y), units);
  const vertical = offer.axis === "vertical";
  const middle = (x + u) / 2 + (vertical ? size : 0);
  const top = -(y + v) / 2;
  return svg`<g class="cad-editor-sketch-dimensions" fill="currentColor" font-size=${size}
      text-anchor=${vertical ? "start" : "middle"} pointer-events="none" data-suggestion=${offer.axis}>
    <text x=${middle} y=${top - size}>${length}</text>
    <text x=${middle} y=${top + size * 2}>Suggested: ${axisNames[offer.axis]}</text>
  </g>`;
}
