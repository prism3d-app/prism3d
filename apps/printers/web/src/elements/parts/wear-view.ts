import { html, nothing } from "lit";
import type { PartKind, PartWear } from "./individual-api";

const decimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const MILLIS_PER_HOUR = 3_600_000;

function amount(value: number | null, scale: number, unit: string): string | null {
  if (value === null) return null;
  const scaled = value / scale;
  const formatted = scaled > 0 && scaled < 0.01 ? `<${decimal.format(0.01)}` : decimal.format(scaled);
  return unit ? `${formatted} ${unit}` : formatted;
}

function printHours(wear: PartWear) {
  return amount(wear.print_ms, MILLIS_PER_HOUR, "h");
}

export function wearSummary(kind: PartKind, wear: PartWear) {
  const value = kind === "plate" ? amount(wear.prints, 1, "") : printHours(wear);
  return html`<span class="printers-parts-row-count">
    ${value ?? "Not recorded"}
    ${value === null ? nothing : html`<span class="printers-parts-row-count-label">${kind === "plate" ? (wear.prints === 1 ? "print" : "prints") : "printed"}</span>`}
  </span>`;
}

export function wearCard(kind: PartKind, wear: PartWear) {
  const metrics = [{ label: "Print time", value: printHours(wear) }];
  if (kind === "plate") metrics.push({ label: "Prints", value: amount(wear.prints, 1, "") });
  if (kind === "nozzle") {
    metrics.push(
      { label: "Estimated filament weight", value: amount(wear.planned_filament_mg, 1_000_000, "kg") },
      { label: "Estimated abrasive length", value: amount(wear.planned_abrasive_filament_mm, 1_000, "m") },
    );
  }
  return html`<section class="printers-parts-card" aria-label="Wear">
    <h2 class="printers-parts-title">Wear</h2>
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
  </section>`;
}
