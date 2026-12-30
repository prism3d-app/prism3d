import { html, nothing } from "lit";
import { live } from "lit/directives/live.js";
import { MAX_FORMULA_LENGTH } from "../../design/formula/tokens";
import type { DimensionTarget } from "./dimension-draft";
import { dimensionCanvas } from "./dimension-workspace";
import { namedSizes } from "./named-size";
import { type RelationActions, type RelationDraft, relationStart } from "./relation-actions";
import {
  connected,
  type Edge,
  existing,
  names,
  type Pair,
  type Relation,
  relationChange,
  relationsOf,
  separation,
} from "./relation-draft";
import { sizeIn } from "./sketch-input";
import type { Drawing } from "./sketch-mode";

export function relationTool(
  draft: Drawing,
  targets: readonly DimensionTarget[],
  open: (mode: RelationDraft, focus: string) => void,
) {
  const edges = targets.filter((target): target is Edge => target.curve.kind === "line");
  const [first, second] = edges;
  if (!first || !second) return nothing;
  const start = () =>
    open(
      {
        phase: "relations",
        draft,
        edges,
        first,
        second,
        stage: { kind: "pick", next: "first" },
      },
      relationStart,
    );
  return html`<button type="button" class="chip cad-editor-relations-tool" @click=${start}>Constraints</button>`;
}

function picker(pair: Pair, position: "first" | "second", actions: RelationActions) {
  const change = ({ currentTarget }: Event) => {
    if (!(currentTarget instanceof HTMLSelectElement)) return;
    const edge = pair.edges[currentTarget.selectedIndex];
    if (edge) actions.choose(position, edge);
  };
  return html`<label class="cad-editor-inspection-field">${position === "first" ? "First edge" : "Second edge"}
    <select class=${`cad-editor-inspection-input cad-editor-${position}-edge`} @change=${change}>
      ${pair.edges.map((edge) => html`<option .selected=${live(edge === pair[position])}>${edge.label}</option>`)}
    </select>
  </label>`;
}

function relationName(pair: Pair, relation: Relation) {
  const label = (id: string) => pair.edges.find(({ curve }) => curve.item === id)?.label ?? id;
  return `${names[relation.kind]} from ${label(relation.first)} and ${label(relation.second)}`;
}

function applied(pair: Pair, actions: RelationActions) {
  const { input } = pair.draft;
  if (input.shape === "rectangle" && input.equalSides)
    return html`<button type="button" data-action="text" @click=${() => actions.remove()}>Remove Equal sides</button>`;
  return relationsOf(pair.draft).map(
    (relation) => html`
    <button type="button" data-action="text" @click=${() => actions.remove(relation)}>Remove ${relationName(pair, relation)}</button>`,
  );
}

function choices(pair: Pair, actions: RelationActions) {
  if (pair.draft.phase === "draw") {
    if (pair.first.field === pair.second.field)
      return html`<button type="button" data-action="primary" @click=${() => actions.measure("distance")}>Distance</button>`;
    if (pair.draft.input.shape === "rectangle" && pair.draft.input.equalSides) return nothing;
    return html`<button type="button" data-action="primary" @click=${() => actions.apply("equal")}>Make sides equal</button>`;
  }
  return html`
    ${(["equal", "parallel", "perpendicular"] as const).map(
      (kind) => html`
      <button type="button" data-action="secondary" ?disabled=${!!existing(pair, kind)}
        @click=${() => actions.apply(kind)}>${names[kind]}</button>`,
    )}
    <button type="button" data-action="secondary" @click=${() => actions.measure("angle")}>Angle</button>
    <button type="button" data-action="secondary" ?disabled=${separation(pair) === undefined}
      @click=${() => actions.measure("distance")}>Distance</button>`;
}

function summary(edge: Edge, { draft }: Pair) {
  const { input } = draft;
  const size = sizeIn(edge.mm, draft.base.design.units);
  if (input.shape === "rectangle") return `${edge.field === "width" ? "Width" : "Height"} · ${size}`;
  const segment = "segments" in input && input.segments.find(({ id }) => id === edge.curve.item);
  if (!segment || !("angle" in segment)) return edge.label;
  const direction = segment.axis ?? segment.angle;
  return `${edge.label} · ${size} · ${direction}`;
}

function conflict(mode: RelationDraft, kind: Relation["kind"]) {
  const name = mode.draft.phase === "draw" ? "Equal sides" : names[kind];
  return html`<div class="cad-editor-sketch-error" role="alert" data-conflict=${kind}>
    <h2 class="cad-editor-sketch-title">Constraint conflicts</h2>
    <p>${name} was not added. Check the dimensions and relations on these edges:</p>
    <ul>
      <li>${summary(mode.first, mode)}</li>
      <li>${summary(mode.second, mode)}</li>
      ${connected(mode).map((relation) => html`<li>${relationName(mode, relation)}</li>`)}
    </ul>
  </div>`;
}

function controls(mode: RelationDraft, actions: RelationActions) {
  const { stage, draft } = mode;
  if (stage.kind === "conflict") return conflict(mode, stage.attempted);
  if (stage.kind === "pick")
    return html`
      <h2 class="cad-editor-sketch-title">Constraints</h2>
      <p class="cad-editor-sketch-note">Pick two straight edges or choose them below. Next pick: ${stage.next} edge.</p>
      <div class="cad-editor-sketch-fields">${picker(mode, "first", actions)}${picker(mode, "second", actions)}</div>
      <div class="cad-editor-sketch-actions">${choices(mode, actions)}</div>
      ${applied(mode, actions)}`;
  const { design } = draft.base;
  const angle = stage.measure === "angle";
  if (stage.kind === "link") return namedSizes(design, actions.use, angle ? "angle" : "length");
  const input = ({ currentTarget }: Event) => {
    if (currentTarget instanceof HTMLInputElement) actions.input(currentTarget.value);
  };
  return html`
    <h2 class="cad-editor-sketch-title">${mode.first.label} and ${mode.second.label}</h2>
    <label class="cad-editor-inspection-field">${names[stage.measure]}
      <input type="text" autocomplete="off" class="cad-editor-inspection-input cad-editor-relation-value"
        maxlength=${MAX_FORMULA_LENGTH} placeholder=${angle ? "deg" : design.units}
        .value=${stage.value} aria-invalid=${stage.invalid} @input=${input}>
    </label>
    ${stage.invalid ? invalidMeasure(mode, angle) : nothing}
    <div class="cad-editor-sketch-actions">
      <button type="submit" data-action="primary">Set ${stage.measure}</button>
      <button type="button" data-action="secondary" ?disabled=${!design.parameters.length}
        @click=${actions.link}>Link named size</button>
    </div>`;
}

function invalidMeasure(mode: RelationDraft, angle: boolean) {
  return html`<div class="cad-editor-sketch-error" role="alert" data-error="invalid-relation">
    ${angle ? "Use an angle between 0° and 180°." : "Use a positive distance with a free length between parallel lines."}
    Check ${summary(mode.first, mode)} and ${summary(mode.second, mode)}.
    ${connected(mode).map((relation) => html`<p>${relationName(mode, relation)}</p>`)}
  </div>`;
}

export function relationWorkspace(mode: RelationDraft, actions: RelationActions) {
  const { stage, first, second } = mode;
  const preview = stage.kind === "edit" ? relationChange(mode, stage.measure, stage.value) : undefined;
  const keep = stage.kind === "conflict";
  return html`<div class="cad-editor-sketch-workspace cad-editor-dimension-workspace">
    <form class="cad-editor-sketch-card" aria-label="Constraints" @submit=${actions.submit}>
      ${controls(mode, actions)}
      <div class="cad-editor-sketch-actions">
        <button type="button" class="cad-editor-dimension-back cad-editor-keep-dimensions"
          data-action=${keep ? "primary" : "text"} @click=${actions.cancel}>
          ${keep ? "Keep dimensions" : stage.kind === "pick" ? "Back to sketch" : "Cancel"}
        </button>
      </div>
    </form>
    <div class="cad-editor-sketch-drawing">
      ${dimensionCanvas(mode.draft, preview, [first.curve.item, second.curve.item], actions.click)}
    </div>
  </div>`;
}
