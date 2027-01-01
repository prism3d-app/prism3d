import { html, nothing } from "lit";
import { localJobsFor } from "../../local/jobs";
import type { EditorPlateId } from "../../open/editor-document";
import type { OpenModel } from "../../open/open-model";
import type { Option } from "../../profiles/offers";
import type { ScopedIntent } from "../../settings/source-intent";
import { type Comparison, compareProfile, type ProfileComparison } from "../../settings/translation";
import { formatValue, type Review } from "./process-fields";
import { profileReview } from "./profile-options";

const labels = new Map([
  ["wall-loops", "Wall loops"],
  ["line-width", "Outer wall width"],
  ["layer-height", "Layer height"],
  ["density", "Sparse infill density"],
]);

const explanations = {
  ambiguous: "Ambiguous mapping",
  mode: "Different unit, percentage basis or automatic mode",
  invalid: "Outside the supported values",
  unsupported: "No equivalent at this scope",
  existing: "Already set for this project",
};

function scope(row: ScopedIntent, plate: number) {
  if (row.scope === "global") return "Global";
  if (row.scope === "plate") return `Plate ${plate}`;
  const name = row.name || row.id;
  return row.scope === "region" ? `Region · ${name}` : name;
}

function valueLabel(row: ScopedIntent) {
  if (row.meaning === "solid-layers") return row.role === "top" ? "Top layers" : "Bottom layers";
  if (row.role === "joint") return "Scarf joint";
  if (row.role === "position") return "Seam";
  return labels.get(row.meaning ?? "") ?? row.key;
}

function explanation(row: Comparison) {
  if (row.outcome === "mapped") return nothing;
  if (row.outcome === "existing") return html`<span class="slicer-page-recipe-note">Keep current Global</span>`;
  return html`<span class="slicer-page-recipe-note">${explanations[row.outcome]} · Original retained.
    ${row.scope === "region" ? "Can’t slice this region." : "Not applied; the selected profile supplies the value."}</span>`;
}

function property(row: ScopedIntent | Comparison, number: number) {
  return html`<div class="slicer-page-recipe-value" data-scope=${row.scope} data-mapping=${"outcome" in row ? row.outcome : nothing}>
    <span>${scope(row, number)} · ${valueLabel(row)}</span>
    <strong>${row.value ? formatValue(row.value) : String(row.original)}</strong>
    ${"outcome" in row ? explanation(row) : nothing}
  </div>`;
}

export function reviewTitle(comparison: ProfileComparison, model: OpenModel, pinned: boolean) {
  if (comparison.kind === "translate" && comparison.blocked) return "Keep the original region";
  if (comparison.file && !pinned) return `Settings from ${model.name}`;
  return "Check printer profile";
}

function fileInfo(result: ProfileComparison) {
  const file = result.file;
  return file?.application ? html`<p>From <bdi>${file.application}</bdi></p>` : nothing;
}

function notice(review: ProfileComparison) {
  if (review.kind === "restore") return html`<p>Restore this plate’s saved settings for the exact build.</p>`;
  if (review.file?.truncated)
    return html`<p role="alert">The file has too many settings to review safely. No partial copy will be sliced.</p>`;
  if (review.blocked)
    return html`<p role="alert">This build can’t preserve the original region. Applying its settings to the whole part would change the design. Keep editing or choose another engine.</p>`;
  if (!review.comparisons.length) return nothing;
  return html`<p>Exact matches apply automatically at their original scope. The originals stay in the project.</p>`;
}

export function recipeView(model: OpenModel, plate: EditorPlateId, option: Option, review: ProfileComparison) {
  const number = model.plates.find((entry) => entry.id === plate)?.number ?? 1;
  const rows = review.kind === "restore" ? review.original : review.comparisons;
  return html`${fileInfo(review)}${profileReview(option)}
    ${notice(review)}
    ${
      rows.length
        ? html`<details class="slicer-page-recipe-values" open>
      <summary class="slicer-page-recipe-summary">Inspect settings and overrides</summary>
      <div class="slicer-page-profile-options">${rows.map((row) => property(row, number))}</div>
    </details>`
        : nothing
    }
    ${review.file?.purge ? html`<p class="slicer-page-caption">Directional purge · Original matrix retained in file order, not applied: ${review.file.purge.join(", ")} mm³</p>` : nothing}
    <p class="slicer-page-caption">Plate ${number} only. Other plates and your preference won’t change.</p>`;
}

export function checkTitle(option: Option) {
  return `Recheck ${option.engine} ${option.offer.native.distribution.release}`;
}

function fieldValues(review: Review, key: string) {
  const query = { site: { scope: "process" }, field: { native: key } } as const;
  const global = review.global.resolve(query);
  const plate = review.plate.resolve(query);
  const effective = plate.status === "ready" ? plate.effective : null;
  const parent = global.status === "ready" ? global.effective : null;
  return html`<div class="slicer-page-recipe-value">
    <span>${key} · ${effective?.source ?? "Unavailable"}</span>
    <strong>${formatValue(effective?.value)}</strong>
    ${effective?.source === "plate" ? html`<span class="slicer-page-recipe-note">Global · ${formatValue(parent?.value)}</span>` : nothing}
  </div>`;
}

export function effectiveValues(model: OpenModel, plate: EditorPlateId, option: Option, review: Review) {
  const current = compareProfile(model, plate, option.offer, option.offer);
  const number = model.plates.find((row) => row.id === plate)?.number ?? 1;
  const previous = localJobsFor(model).previous(plate);
  const locals = current?.kind === "restore" ? current.original.filter((row) => row.id) : [];
  return html`${profileReview(option)}
    <div class="slicer-page-profile-options">
      ${review.fields.filter(({ binding }) => !!binding).map(({ rule }) => fieldValues(review, rule.key))}
      ${locals.map((row) => property(row, number))}
    </div>
    ${previous ? html`<p>Out of date · ${previous.distribution.id} ${previous.distribution.release} · ${previous.profiles.process.id}</p>` : nothing}`;
}
