import { html, nothing } from "lit";
import type { Units } from "../../design/design";
import { planeOptions, type Section, showDistance } from "../../section/plane";

export interface SectionPanel {
  readonly section: Section;
  readonly units: Units;
  readonly invalid: boolean;
  readonly text: string | undefined;
  readonly input: (event: Event) => void;
  readonly commit: (event: Event) => void;
  readonly standard: (event: Event) => void;
  readonly flip: () => void;
  readonly close: () => void;
}

export function sectionPanel(panel: SectionPanel) {
  const { section, units, invalid, text, input, commit, standard, flip, close } = panel;
  const { anchor, distance, flipped } = section;
  const leave = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    close();
  };
  return html`
    <form class="cad-editor-section-card" aria-label="Section view" @submit=${commit} @keydown=${leave}>
      <h2 class="cad-editor-inspection-title">Section view</h2>
      <label class="cad-editor-inspection-field">Cut at
        <select class="cad-editor-inspection-input" @change=${standard}>
          ${planeOptions.map(({ id, label }) => html`<option value=${id} .selected=${id === anchor.source}>${label}</option>`)}
          ${anchor.source === "face" ? html`<option value="face" .selected=${true}>${anchor.label}</option>` : nothing}
        </select>
      </label>
      <p class="cad-editor-inspection-note">Or click a flat face on the model.</p>
      <label class="cad-editor-inspection-field">Distance
        <input class="cad-editor-inspection-input" name="distance" type="text" inputmode="decimal"
          autocomplete="off" .value=${text ?? showDistance(distance, units)} aria-invalid=${invalid}
          @input=${input} @change=${commit}>
      </label>
      ${
        invalid
          ? html`<p class="cad-editor-inspection-error" role="alert">Enter a distance, such as 12 mm.</p>`
          : nothing
      }
      <div class="cad-editor-inspection-actions">
        <button type="button" data-action="secondary" aria-pressed=${flipped} @click=${flip}>Flip</button>
        <button type="button" data-action="text" @click=${close}>Close</button>
      </div>
      <p class="cad-editor-inspection-note">Changes the view only, not the design.</p>
    </form>`;
}
