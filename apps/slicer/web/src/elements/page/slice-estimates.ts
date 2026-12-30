import { html, nothing } from "lit";
import type { CompletedSlice } from "../../server/results";
import "./slice-estimates.css";

function printTime(seconds: number | null | undefined) {
  if (seconds == null) return "Unknown";
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const rest = seconds % 60;
  return [hours && `${hours} h`, minutes && `${minutes} min`, rest && `${rest} s`].filter(Boolean).join(" ") || "0 s";
}

function grams(milligrams: number | null | undefined) {
  return milligrams == null
    ? "Unknown"
    : `${(milligrams / 1_000).toLocaleString(undefined, { maximumFractionDigits: 3 })} g`;
}

function sumKnown(weights: readonly (number | null | undefined)[]) {
  let sum = 0;
  for (const weight of weights) {
    if (weight == null) return null;
    sum += weight;
  }
  return Number.isSafeInteger(sum) ? sum : null;
}

type Material = NonNullable<CompletedSlice["result"]["estimates"]>["filaments"][number];

function metric(label: string, value: string) {
  return html`<div class="slicer-page-slice-value">
    <dt class="slicer-page-slice-label">${label}</dt><dd class="slicer-page-slice-number">${value}</dd>
  </div>`;
}

function filamentRow(name: string, use: Material | undefined) {
  return html`<li>
    <strong>${name}</strong>
    <dl class="slicer-page-slice-breakdown">
      ${metric("Total", grams(use?.total_milligrams))}
      ${metric("Support", grams(use?.support_milligrams))}
      ${metric("Purge", grams(use?.purge_milligrams))}
    </dl>
  </li>`;
}

function notices({ result }: CompletedSlice) {
  if (!result.messages.length) return nothing;
  return html`<ul class="slicer-page-slice-notices" aria-label="Engine messages">
    ${result.messages.map(
      ({ level, text }) => html`<li class="slicer-page-slice-notice" data-level=${level}>
      <strong>${level === "warning" ? "Warning" : "Note"}</strong>
      <div>${text}</div>
    </li>`,
    )}
  </ul>`;
}

export function sliceEstimates(target: CompletedSlice, plate: string) {
  const estimates = target.result.estimates;
  const uses = estimates?.filaments ?? [];
  // The immutable recipe and engine summary share native filament profile order.
  const profiles = target.profile.settings.profiles.filaments;
  const slots = Array.from({ length: Math.max(profiles.length, uses.length) }, (_, slot) => uses[slot]);
  const total = sumKnown(slots.map((use) => use?.total_milligrams));
  return html`<section class="slicer-page-slice-estimates" aria-label="Plate estimates">
    <h3 class="slicer-page-slice-heading">${plate}</h3>
    <dl class="slicer-page-slice-metrics">
      ${metric("Print time", printTime(estimates?.print_seconds))}
      ${metric("Filament", grams(total))}
    </dl>
    <ul class="slicer-page-slice-materials" aria-label="Filament use">
      ${slots.map((use, i) => filamentRow(profiles[i] ?? `Filament ${i + 1}`, use))}
    </ul>
    ${notices(target)}
  </section>`;
}
