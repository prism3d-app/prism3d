import { html, nothing } from "lit";
import { live } from "lit/directives/live.js";
import { readSketch } from "../../sketch/sketch";
import { guidesOf } from "./construction-guides";
import { type LinkActions, linkFocus } from "./link-actions";
import { canLink, fixedOptions, type LinkDraft, linkNames, movingOptions, previewLink, startLinks } from "./link-draft";
import { type LinkPick, pickPosition } from "./link-picks";
import { finished } from "./offset-draft";
import type { ProjectedCurve } from "./projection-lines";
import { areaWith } from "./projection-pick";
import type { Drawing } from "./sketch-mode";
import { sketchSheet } from "./sketch-sheet";

export function linkTool(draft: Drawing, hasGeometry: boolean, open: (mode: LinkDraft, focus: string) => void) {
  if (!canLink(draft, hasGeometry)) return nothing;
  return html`<button type="button" class="chip cad-editor-link-tool"
    @click=${() => open(startLinks(draft), linkFocus)}>Other constraints</button>`;
}

function picker<T>(
  name: string,
  options: readonly T[],
  chosen: T,
  label: (option: T) => string,
  select: (option: T) => void,
) {
  const change = ({ currentTarget }: Event) => {
    if (!(currentTarget instanceof HTMLSelectElement)) return;
    const item = options[currentTarget.selectedIndex];
    if (item !== undefined) select(item);
  };
  return html`<label class="cad-editor-inspection-field">${name}
    <select class=${`cad-editor-inspection-input ${name === "Relation" ? "cad-editor-link-kind" : ""}`} @change=${change}>
      ${options.map((item) => html`<option .selected=${live(item === chosen)}>${label(item)}</option>`)}
    </select>
  </label>`;
}

const label = (pick: LinkPick) => pick.label;
function controls(mode: LinkDraft, moving: readonly LinkPick[], fixed: readonly LinkPick[], actions: LinkActions) {
  const { pair, kinds, draft } = mode;
  if (!pair) return nothing;
  const axes = (draft.input.construction ?? []).map((line) => line.id);
  return html`${picker("Relation", kinds, pair.kind, (kind) => linkNames[kind], actions.kind)}
    ${picker("Moving geometry", moving, pair.moving, label, actions.select)}
    ${picker("Fixed geometry", fixed, pair.fixed, label, actions.select)}
    ${
      pair.kind === "symmetric" && pair.axis
        ? picker(
            "Construction axis",
            axes,
            pair.axis,
            (id) => `Construction line ${axes.indexOf(id) + 1}`,
            actions.axis,
          )
        : nothing
    }`;
}

function applied({ draft }: LinkDraft, actions: LinkActions) {
  const links = draft.input.links;
  if (!links?.length) return nothing;
  const earlier = new Map(draft.base.design.steps.map((step) => [step.id, step.name]));
  return html`<ul class="cad-editor-sketch-projections">${links.map(
    (link) => html`
      <li class="cad-editor-sketch-projection-link">
        <span>${link.item} · ${earlier.get(link.target.step) ?? link.target.step} · ${link.target.item}</span>
        <button type="button" class="chip cad-editor-link-remove" @click=${() => actions.remove(link)}>Remove ${linkNames[link.kind]}</button>
      </li>`,
  )}</ul>`;
}

function pickMarks(picks: readonly LinkPick[], pair: LinkDraft["pair"]) {
  return picks.flatMap((pick) => {
    const point = pickPosition(pick);
    return point ? [{ point, chosen: pick === pair?.moving || pick === pair?.fixed }] : [];
  });
}

function sheet(
  mode: LinkDraft,
  picks: readonly LinkPick[],
  preview: ReturnType<typeof previewLink>,
  actions: LinkActions,
) {
  const { draft, pair } = mode;
  const input = finished(draft);
  const construction = guidesOf(draft);
  const fixed = new Set(picks.filter((pick) => pick.step).map((pick) => pick.curve));
  const projected: ProjectedCurve[] = [...fixed].map((curve) => ({
    curve,
    state: curve === pair?.fixed.curve ? "chosen" : "offered",
  }));
  if (pair) projected.push({ curve: pair.moving.curve, state: "chosen" });
  if (preview && typeof preview !== "string")
    for (const curve of preview.curves) projected.push({ curve, state: "preview" });
  return sketchSheet({
    area: areaWith(draft.area, [...construction, ...projected.map((item) => item.curve)]),
    plane: input.plane,
    shape: readSketch(input, draft.base.design),
    construction,
    projected,
    marks: pickMarks(picks, pair),
    corner: undefined,
    pending: false,
    sizeOnRelease: false,
    move: () => {},
    click: (point, scale) => actions.click(picks, point, scale),
  });
}

function selection(mode: LinkDraft) {
  const { pair } = mode;
  const moving = pair ? movingOptions(mode, pair.kind) : [];
  const fixed = pair ? fixedOptions(mode, pair.kind, pair.moving) : [];
  const preview = previewLink(mode);
  const issue = mode.issue ?? (typeof preview === "string" ? preview : undefined);
  return { moving, fixed, preview, issue };
}

export function linkWorkspace(mode: LinkDraft, actions: LinkActions) {
  const { pair } = mode;
  const { moving, fixed, preview, issue } = selection(mode);
  return html`<div class="cad-editor-sketch-workspace">
    <form class="cad-editor-sketch-card" aria-label="Other constraints" @submit=${actions.submit}>
      <h2 class="cad-editor-sketch-title">Other constraints</h2>
      ${applied(mode, actions)}
      <p class="cad-editor-sketch-note">${preview === undefined ? "Constraint applied. Choose new geometry or another relation to add one." : "Pick on the canvas or choose below. The dashed preview changes only the moving sketch."}</p>
      ${controls(mode, moving, fixed, actions)}
      ${issue ? html`<p class="cad-editor-sketch-error" role="alert" data-error=${mode.issue ? "pick" : "constraint"}>${issue}</p>` : nothing}
      <div class="cad-editor-sketch-actions">
        ${mode.issue ? html`<button type="button" data-action="secondary" @click=${actions.keepSelection}>Keep selection</button>` : nothing}
        ${pair && preview !== undefined ? html`<button type="submit" data-action="primary" ?disabled=${!!issue}>Apply ${linkNames[pair.kind].toLowerCase()}</button>` : nothing}
        <button type="button" class="cad-editor-link-cancel" data-action="secondary" @click=${actions.cancel}>Cancel</button>
      </div>
    </form>
    <div class="cad-editor-sketch-drawing">${sheet(mode, [...moving, ...fixed], preview, actions)}</div>
  </div>`;
}
