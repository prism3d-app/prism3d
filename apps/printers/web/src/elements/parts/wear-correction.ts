import { html } from "lit";
import type { IndividualDetail, PartWear } from "./individual-api";
import { wearMetrics } from "./wear-view";

function inputValue(value: number | null, units: number) {
  return value === null ? "" : String(value / units);
}

function parseTotal(input: string, units: number): number | null | undefined {
  if (input === "") return null;
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(input)) return undefined;
  const number = Number(input);
  const scaled = Math.round(number * units);
  if ((units === 1 && !Number.isInteger(number)) || !Number.isSafeInteger(scaled)) return undefined;
  return scaled;
}

function corrected(detail: IndividualDetail, data: FormData): PartWear | undefined {
  const totals = { ...detail.wear };
  for (const [key, , units] of wearMetrics(detail.part.details.kind)) {
    const input = String(data.get(key) ?? "").trim();
    if (input === inputValue(totals[key], units)) continue;
    const total = parseTotal(input, units);
    if (total === undefined) return undefined;
    totals[key] = total;
  }
  return totals;
}

interface Actions {
  readonly cancel: () => void;
  readonly save: (totals: PartWear) => void;
  readonly invalid: () => void;
}

export function correctionScreen(detail: IndividualDetail, saving: boolean, actions: Actions) {
  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    if (saving || !(event.currentTarget instanceof HTMLFormElement)) return;
    const totals = corrected(detail, new FormData(event.currentTarget));
    if (totals) actions.save(totals);
    else actions.invalid();
  };
  return html`<form class="printers-parts-card printers-parts-narrow" aria-label="Correct wear" @submit=${submit}>
      <p class="printers-parts-muted">Set the totals for ${detail.part.details.name}. Leave a value blank if it isn't known. Future jobs add to the corrected totals.</p>
      <fieldset class="printers-parts-fields" ?disabled=${saving}>
        ${wearMetrics(detail.part.details.kind).map(
          ([key, label, units, unit]) => html`<label data-field>
            ${key === "print_ms" ? "Print hours" : unit ? `${label} (${unit})` : label}
            <input name=${String(key)} inputmode=${units === 1 ? "numeric" : "decimal"}
              .value=${inputValue(detail.wear[key], units)} />
          </label>`,
        )}
      </fieldset>
      <div class="printers-parts-actions">
        <button type="button" data-action="secondary" ?disabled=${saving} @click=${actions.cancel}>Cancel</button>
        <button type="submit" data-action="primary" ?disabled=${saving}>Save</button>
      </div>
    </form>`;
}
