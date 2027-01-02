import { html, nothing } from "lit";
import type { PartKind, PartWear } from "./individual-api";

const decimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const MILLIS_PER_HOUR = 3_600_000;

type Metric = readonly [key: keyof PartWear, label: string, scale: number, unit: string];

const time = ["print_ms", "Print time", MILLIS_PER_HOUR, "h"] as const satisfies Metric;
const prints = ["prints", "Prints", 1, ""] as const satisfies Metric;

export function wearMetrics(kind: PartKind): readonly Metric[] {
  if (kind === "plate") return [time, prints];
  if (kind === "nozzle") {
    return [
      time,
      ["planned_filament_mg", "Estimated filament weight", 1_000_000, "kg"],
      ["planned_abrasive_filament_mm", "Estimated abrasive length", 1_000, "m"],
    ];
  }
  return [time];
}

function amount(value: number | null, scale: number, unit: string): string | null {
  if (value === null) return null;
  const scaled = value / scale;
  const formatted = scaled > 0 && scaled < 0.01 ? `<${decimal.format(0.01)}` : decimal.format(scaled);
  return unit ? `${formatted} ${unit}` : formatted;
}

function printHours(wear: PartWear) {
  return amount(wear.print_ms, MILLIS_PER_HOUR, "h");
}

export function partUsage(kind: PartKind, wear: PartWear) {
  return kind === "plate"
    ? { value: amount(wear.prints, 1, ""), label: wear.prints === 1 ? "print" : "prints" }
    : { value: printHours(wear), label: "printed" };
}

export function wearSummary(kind: PartKind, wear: PartWear, worn: boolean) {
  const { value, label } = partUsage(kind, wear);
  return html`<span class="printers-parts-row-count">
    ${worn ? html`<span class="printers-parts-worn">Worn</span> ` : nothing}
    ${value ?? "Not recorded"}
    ${value === null ? nothing : html`<span class="printers-parts-row-count-label">${label}</span>`}
  </span>`;
}

export interface WearActions {
  readonly mark: () => void;
  readonly correct: () => void;
  readonly disabled: boolean;
}

export function wearChanges(kind: PartKind, previous: PartWear, totals: PartWear) {
  const shown = (value: number | null, scale: number, unit: string) => amount(value, scale, unit) ?? "Not recorded";
  return wearMetrics(kind)
    .filter(([key]) => previous[key] !== totals[key])
    .map(
      ([key, label, scale, unit]) =>
        `${label}: ${shown(previous[key], scale, unit)} → ${shown(totals[key], scale, unit)}`,
    )
    .join(" · ");
}

export function wearCard(kind: PartKind, wear: PartWear, worn: boolean, actions?: WearActions) {
  const metrics = wearMetrics(kind).map(([key, label, scale, unit]) => ({
    label,
    value: amount(wear[key], scale, unit),
  }));
  return html`<section class="printers-parts-card" aria-label="Wear">
    <h2 class="printers-parts-title" id="part-wear-title" tabindex="-1">Wear ${worn ? html`<span class="printers-parts-worn">Worn</span>` : nothing}</h2>
    ${
      metrics.every(({ value }) => value === null)
        ? html`<p class="printers-parts-muted">No wear recorded.</p>`
        : html`<dl class="printers-parts-wear-metrics">
            ${metrics.map(
              ({ label, value }) => html`<div class="printers-parts-wear-metric">
                <dt class="printers-parts-hint">${label}</dt>
                <dd class="printers-parts-wear-value">${value ?? "Not recorded"}</dd>
              </div>`,
            )}
          </dl>`
    }
    ${
      actions
        ? html`<div class="printers-parts-actions">
            ${worn ? nothing : html`<button type="button" data-action="secondary" ?disabled=${actions.disabled} @click=${actions.mark}>Mark as worn</button>`}
            <button type="button" data-action="text" data-correct-wear ?disabled=${actions.disabled} @click=${actions.correct}>Correct</button>
          </div>`
        : nothing
    }
  </section>`;
}
