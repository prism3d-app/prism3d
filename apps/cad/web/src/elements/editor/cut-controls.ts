import { html, nothing } from "lit";
import type { CutTarget, Depth, PickTarget } from "./extrude-draft";

export function resultControl(
  target: CutTarget | undefined,
  fixed: boolean,
  pending: boolean,
  change: (cut: boolean) => void,
) {
  return html`
    <div>
      <p class="cad-editor-inspection-note">Result</p>
      ${
        fixed
          ? html`<span>${target ? "Cut" : "New body"}</span>`
          : html`<div role="group" aria-label="Extrusion result" class="cad-editor-extrude-results">
          <button type="button" class="chip cad-editor-extrude-result" aria-pressed=${!target} ?disabled=${pending}
            @click=${() => change(false)}>New body</button>
          <button type="button" class="chip cad-editor-extrude-result" aria-pressed=${!!target} ?disabled=${pending}
            @click=${() => change(true)}>Cut</button>
        </div>`
      }
    </div>`;
}

export function targetControl(target: CutTarget | undefined, fixed: boolean, pending: boolean, choose: () => void) {
  if (!target) return nothing;
  return html`<div class="cad-editor-inspection-field">
    <span class="cad-editor-inspection-note">Cut from</span>
    ${
      fixed
        ? html`<span>${target.name}</span>`
        : html`<button type="button" class="chip" ?disabled=${pending} @click=${choose}>${target.name}</button>`
    }
  </div>`;
}

export function endControl(
  end: Depth["end"],
  through: boolean,
  pending: boolean,
  canSubmit: boolean,
  choose: (end: Depth["end"]) => void,
  submit: () => void,
) {
  const enter = (event: KeyboardEvent) => {
    if (!end || !canSubmit || event.key !== "Enter") return;
    event.preventDefault();
    if (!event.repeat) submit();
  };
  return html`<div>
    <p class="cad-editor-inspection-note">End condition</p>
    <div role="group" aria-label="End condition" class="cad-editor-extrude-results">
      <button type="button" class="chip cad-editor-extrude-result" aria-pressed=${end === undefined}
        ?disabled=${pending} @click=${() => choose(undefined)}>Depth</button>
      ${
        through
          ? html`<button id="cad-cut-through" type="button" class="chip cad-editor-extrude-result" aria-pressed=${end === "through"}
            ?disabled=${pending} @click=${() => choose("through")} @keydown=${end === "through" ? enter : nothing}>Through all</button>`
          : nothing
      }
      <button id="cad-extrude-face" type="button" class="chip cad-editor-extrude-result" aria-pressed=${end === "face"}
        ?disabled=${pending} @click=${() => choose("face")} @keydown=${end === "face" ? enter : nothing}>Up to face</button>
    </div>
  </div>`;
}

export function bodyChoice(
  mode: PickTarget,
  point: (target: CutTarget) => void,
  pick: (target: CutTarget) => void,
  back: () => void,
) {
  const { targets } = mode;
  return html`
    <section class="cad-editor-extrude-card" aria-label="Choose the body to cut">
      <h2 class="cad-editor-inspection-title">Extrude</h2>
      <p>${targets.length ? "Choose the body to cut." : "There is no body to cut. Make a body first."}</p>
      ${targets.map(
        (target) => html`
        <button type="button" class="chip cad-editor-cut-target" @focus=${() => point(target)}
          @pointerenter=${() => point(target)} @click=${() => pick(target)}>${target.name}</button>`,
      )}
      <p class="cad-editor-inspection-note">Enter selects the body · Esc cancels</p>
      <button type="button" class="cad-editor-cut-back" data-action="text" @click=${back}>Back to Extrude</button>
    </section>`;
}
