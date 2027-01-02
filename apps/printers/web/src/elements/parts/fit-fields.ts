import { html, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { Details, Model } from "../../fleet-data/parts-wire";

export type FitKind = Details["compatibility"]["kind"];

export interface Fits {
  readonly kind: FitKind;
  readonly models: readonly Model[];
  readonly choose: (kind: FitKind) => void;
  readonly empty?: TemplateResult;
}

export function fitsFields({ kind, models, choose, empty }: Fits, value?: Details["compatibility"]) {
  const checked = new Set(value?.kind === "models" ? value.models : []);
  const missing = [...checked].filter((id) => !models.some((model) => model.id === id));
  const choices = [...models, ...missing.map((id) => ({ id, name: "Unavailable model" }))];
  return html`
    <label class="text-field">
      Fits
      <select name="fits" .value=${kind} @change=${(event: Event) => chooseFit(event, choose)}>
        <option value="unknown">Not recorded</option>
        <option value="universal">Any printer</option>
        <option value="models">Specific printer models</option>
      </select>
    </label>
    <fieldset class="printers-parts-fields" ?hidden=${kind !== "models"} ?disabled=${kind !== "models"}>
      <legend>Printer models</legend>
      ${
        choices.length
          ? repeat(
              choices,
              ({ id }) => id,
              ({ id, name }) => html`<label class="checkbox">
              <input type="checkbox" name="models" value=${id} ?checked=${checked.has(id)}> ${name}
            </label>`,
            )
          : (empty ?? html`<p class="printers-parts-muted">No printer models are available.</p>`)
      }
    </fieldset>`;
}

function chooseFit(event: Event, choose: Fits["choose"]) {
  if (!(event.currentTarget instanceof HTMLSelectElement)) return;
  const kind = event.currentTarget.value;
  if (kind === "unknown" || kind === "universal" || kind === "models") choose(kind);
}
