import { html, nothing } from "lit";
import type { BuildOption, ComparisonRefusal, EngineChoices, Report } from "./engine-comparison";

const reasons: Partial<Record<ComparisonRefusal["reason"], string>> = {
  "missing-reference": "A picked edge or face is missing.",
  "ambiguous-reference": "A picked edge or face is ambiguous.",
  "split-reference": "A picked edge or face has split.",
  limit: "The comparison ran out of memory.",
  timeout: "The comparison took too long.",
  withdrawn: "The new engine was withdrawn.",
  cancelled: "Comparison cancelled.",
  stale: "Your design changed. Compare again before you switch.",
};

export function recovery({ reason, reference }: ComparisonRefusal, keep: () => void, retry?: () => void) {
  const again = reason === "withdrawn" ? keep : retry;
  const label = reason === "withdrawn" ? "Choose another" : reason === "stale" ? "Compare again" : "Try again";
  return html`<p role="alert">${reasons[reason] ?? "The copy could not be built."}</p>
    ${reference ? html`<p>Required reference: ${reference}</p>` : nothing}
    ${again ? html`<button type="button" data-action="primary" @click=${again}>${label}</button>` : nothing}
    <button type="button" data-action="secondary" @click=${keep}>Keep current</button>`;
}

export function engineChoices(choices: EngineChoices, choose: (option: BuildOption) => void, close: () => void) {
  return html`<p>Saved with this design. Changing your settings never changes it.</p>
    <dl><dt>${choices.capability}</dt><dd>${choices.current.title}</dd></dl>
    <ul class="cad-editor-engine-options">
      ${choices.options.map(
        (item) => html`<li><button type="button" data-action="secondary"
          ?disabled=${Boolean(item.unavailable || item.id === choices.current.id)}
          @click=${() => choose(item)}>${item.title}</button>
          ${item.unavailable ? html`<span>${item.unavailable}</span>` : nothing}</li>`,
      )}
    </ul>
    <button type="button" data-action="secondary" @click=${close}>Close</button>`;
}

function extent(value: Report["changes"][number]["to"]) {
  return value.bounds.map(({ min, max }) => (max - min).toFixed(2)).join(" × ");
}

function summary(report: Report, next: boolean) {
  return html`<dl class="cad-editor-engine-results">
    ${report.changes.map(({ id, from, to, lowerMm, upperMm }) => {
      const shape = next ? to : from;
      return html`<dt>${id}</dt><dd>${extent(shape)} mm · ${shape.faces} faces · ${shape.components} components</dd>
        <dt>Volume</dt><dd>${shape.volumeMm3 === null ? "Unavailable" : `${shape.volumeMm3.toFixed(3)} mm³`}</dd>
        <dt>Surface deviation</dt><dd>${lowerMm.toFixed(3)}–${upperMm.toFixed(3)} mm</dd>`;
    })}
  </dl>`;
}

export function compared(
  report: Report,
  next: boolean,
  hasPreview: boolean,
  show: (next: boolean) => void,
  adopt: () => void,
  keep: () => void,
) {
  return html`<p role="status">${report.compatible ? "No incompatible differences found" : "The new result is incompatible"}</p>
    <div class="cad-editor-engine-switch" role="group" aria-label="Comparison result"
      @keydown=${(event: KeyboardEvent) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const useNew = event.key === "ArrowRight";
        show(useNew);
        const group = event.currentTarget;
        if (group instanceof HTMLElement) group.querySelectorAll("button")[Number(useNew)]?.focus();
      }}>
      <button type="button" class="chip" aria-pressed=${!next} @click=${() => show(false)}>Current</button>
      <button type="button" class="chip" aria-pressed=${next} @click=${() => show(true)}>New</button>
    </div>
    ${next && hasPreview ? html`<p role="status">Showing the new result. Not part of your design yet.</p>` : nothing}
    ${summary(report, next)}
    <p>Your design changes only if you use the new engine. You can undo it.</p>
    <button type="button" data-action="primary" ?disabled=${!report.compatible} @click=${adopt}>Use new engine</button>
    <button type="button" data-action="secondary" @click=${keep}>Keep current</button>`;
}
