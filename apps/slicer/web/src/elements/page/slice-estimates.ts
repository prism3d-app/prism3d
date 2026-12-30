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

function filamentRow(name: string, use: Material | undefined) {
  return html`<li>
    <strong>${name}</strong>
    <dl>
      <div><dt>Total</dt><dd>${grams(use?.total_milligrams)}</dd></div>
      <div><dt>Support</dt><dd>${grams(use?.support_milligrams)}</dd></div>
      <div><dt>Purge</dt><dd>${grams(use?.purge_milligrams)}</dd></div>
    </dl>
  </li>`;
}

function notices({ result }: CompletedSlice) {
  if (!result.messages.length) return nothing;
  return html`<ul class="slicer-page-slice-notices" aria-label="Engine messages">
    ${result.messages.map(
      ({ level, text }) => html`<li data-level=${level}>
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
    <h3>${plate}</h3>
    <dl class="slicer-page-slice-metrics">
      <div><dt>Print time</dt><dd>${printTime(estimates?.print_seconds)}</dd></div>
      <div><dt>Filament</dt><dd>${grams(total)}</dd></div>
    </dl>
    <ul class="slicer-page-slice-materials" aria-label="Filament use">
      ${slots.map((use, i) => filamentRow(profiles[i] ?? `Filament ${i + 1}`, use))}
    </ul>
    ${notices(target)}
  </section>`;
}
