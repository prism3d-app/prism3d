import { html, nothing } from "lit";
import type { EditorPlateId } from "../../open/editor-document";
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
  if (!weights.length) return null;
  let sum = 0;
  for (const weight of weights) {
    if (weight == null) return null;
    sum += weight;
  }
  return Number.isSafeInteger(sum) ? sum : null;
}

type Material = NonNullable<CompletedSlice["result"]["estimates"]>["filaments"][number];

function materialSlots({ result, profile }: CompletedSlice) {
  const uses = result.estimates?.filaments ?? [];
  const profiles = profile.settings.profiles.filaments;
  return Array.from({ length: Math.max(profiles.length, uses.length) }, (_, slot) => ({
    name: profiles[slot] ?? `Filament ${slot + 1}`,
    use: uses[slot],
  }));
}

function summarize(target: CompletedSlice) {
  // The immutable recipe and engine summary share native filament profile order.
  const slots = materialSlots(target);
  return {
    slots,
    seconds: target.result.estimates?.print_seconds,
    total: sumKnown(slots.map(({ use }) => use?.total_milligrams)),
    support: sumKnown(slots.map(({ use }) => use?.support_milligrams)),
    purge: sumKnown(slots.map(({ use }) => use?.purge_milligrams)),
  };
}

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
  const { seconds, total, slots } = summarize(target);
  return html`<section class="slicer-page-slice-estimates" aria-label="Plate estimates">
    <h3 class="slicer-page-slice-heading">${plate}</h3>
    <dl class="slicer-page-slice-metrics">
      ${metric("Print time", printTime(seconds))}
      ${metric("Filament", grams(total))}
    </dl>
    <ul class="slicer-page-slice-materials" aria-label="Filament use">
      ${slots.map(({ name, use }) => filamentRow(name, use))}
    </ul>
    ${notices(target)}
  </section>`;
}

export function slicedPlateTotals(
  targets: readonly CompletedSlice[],
  plates: readonly { readonly id: EditorPlateId; readonly name: string | null; readonly number: number }[],
) {
  if (plates.length < 2 || !targets.length) return nothing;
  const byId = new Map(targets.map((target) => [target.editorPlate, target]));
  const rows = plates.flatMap(({ id, number, name }) => {
    const target = byId.get(id);
    return target ? [{ number, name, ...summarize(target) }] : [];
  });
  const count = `${targets.length} of ${plates.length} plates sliced`;
  return html`<section class="slicer-page-slice-totals" aria-label="All sliced plates">
    <h3 class="slicer-page-slice-heading">All sliced plates</h3>
    <p class="slicer-page-slice-count">${count}</p>
    <dl class="slicer-page-slice-metrics">
      ${metric("Print time", printTime(sumKnown(rows.map(({ seconds }) => seconds))))}
      ${metric("Filament", grams(sumKnown(rows.map(({ total }) => total))))}
      ${metric("Support", grams(sumKnown(rows.map(({ support }) => support))))}
      ${metric("Purge", grams(sumKnown(rows.map(({ purge }) => purge))))}
    </dl>
    <ul class="slicer-page-slice-totals-list" aria-label="Sliced plates">
      ${rows.map(({ number, name, seconds, total }) => {
        const label = `Plate ${String(number).padStart(2, "0")}`;
        return html`<li><strong>${name ? `${label} · ${name}` : label}</strong>
          <div>${printTime(seconds)} · ${grams(total)}</div></li>`;
      })}
    </ul>
  </section>`;
}
