import { html, nothing } from "lit";
import { exact, type JobAlerts, type Recipient, selectable } from "../../settings/job-alerts";
import { type JobProgress, parseThresholds, progressEvents, type Thresholds } from "../../settings/job-progress";
import { banner, settingsHeading } from "../../settings/view";

export function cameraAccess() {
  return html`<section class="settings-page-card" aria-label="Camera access">
    ${settingsHeading("Camera access")}
    <p class="quiet">Use only the assigned, authorized camera for the current print.
      Opening these settings or reviewing changes never takes a photo. Plate-check photos are not configured here.</p>
  </section>`;
}

export type ProgressPanel =
  | { readonly kind: "progress"; readonly step: "edit"; readonly milestones: string; readonly nearEnd: string }
  | { readonly kind: "progress"; readonly step: "review"; readonly thresholds: Thresholds };

export function progressEditor(progress: JobProgress): ProgressPanel {
  return {
    kind: "progress",
    step: "edit",
    milestones: progress.milestones.join(", "),
    nearEnd: String(progress.near_end),
  };
}

interface ProgressActions {
  readonly id: string;
  readonly busy: boolean;
  readonly update: (panel: ProgressPanel, focus?: string) => void;
  readonly apply: (thresholds: Thresholds) => void;
  readonly cancel: () => void;
}

export function progressPanel(panel: ProgressPanel, actions: ProgressActions) {
  const { id, busy, update, apply, cancel } = actions;
  if (panel.step === "review") {
    return html`
      ${settingsHeading("Review milestones", "Workshop", id)}
      <dl>
        <dt>Progress</dt><dd>${panel.thresholds.milestones.map((p) => `${p}%`).join(", ")}</dd>
        <dt>Near the end</dt><dd>${panel.thresholds.near_end}%</dd>
      </dl>
      <p class="quiet">Only future crossings use these thresholds. Destinations with photos off receive text only.</p>
      <div class="printers-settings-alert-actions">
        <button data-action="primary" type="button" ?disabled=${busy} @click=${() => apply(panel.thresholds)}>Apply to draft</button>
        <button data-action="secondary" type="button" @click=${cancel}>Cancel</button>
      </div>`;
  }
  const thresholds = parseThresholds(panel.milestones, panel.nearEnd);
  return html`
    ${settingsHeading("Progress and photos", "Workshop", id)}
    <label class="text-field">Progress milestones (%)
      <input type="text" maxlength="385" .value=${panel.milestones} ?disabled=${busy} data-alert-focus="milestones"
        aria-describedby="printer-progress-rules" @input=${(e: Event) => {
          if (e.currentTarget instanceof HTMLInputElement) update({ ...panel, milestones: e.currentTarget.value }, "");
        }}>
    </label>
    <label class="text-field">Near the end (%)
      <input type="text" inputmode="numeric" maxlength="2" .value=${panel.nearEnd} ?disabled=${busy}
        aria-describedby="printer-progress-rules" @input=${(e: Event) => {
          if (e.currentTarget instanceof HTMLInputElement) update({ ...panel, nearEnd: e.currentTarget.value }, "");
        }}>
    </label>
    <p class="quiet" id="printer-progress-rules">Use distinct whole percentages in increasing order. Enter 1–99, with every milestone below Near the end.</p>
    ${thresholds ? nothing : banner("Check the percentages before reviewing.", "invalid_milestones")}
    <div class="printers-settings-alert-actions">
      <button type="button" data-action="primary" ?disabled=${busy || !thresholds} @click=${() => {
        if (thresholds) update({ kind: "progress", step: "review", thresholds });
      }}>Review changes</button>
      <button type="button" data-action="secondary" @click=${cancel}>Cancel</button>
    </div>`;
}

interface DraftEditor {
  readonly draft: JobAlerts;
  readonly busy: boolean;
  readonly edit: (draft: JobAlerts) => void;
}

const progressLabels = {
  milestones_enabled: "Progress milestones",
  near_end_enabled: "Approaching completion",
  bambu_error_enabled: "Bambu error",
};

export function progressToggles({ draft, busy, edit }: DraftEditor) {
  return progressEvents.map(
    (event) => html`<label class="checkbox printers-settings-alert-row">
    <input type="checkbox" ?disabled=${busy} .checked=${draft.progress[event]}
      @change=${() => edit({ ...draft, progress: { ...draft.progress, [event]: !draft.progress[event] } })}>
    <span>${progressLabels[event]}</span>
  </label>`,
  );
}

export function photoChoices(editor: DraftEditor, list: readonly Recipient[], names: ReadonlyMap<string, string>) {
  return list.map((row) => photoChoice(editor, row, names.get(row.id) ?? row.name));
}

function photoChoice({ draft, busy, edit }: DraftEditor, row: Recipient, name: string) {
  const selected = draft.photos.some((choice) => exact(choice, row));
  if (!draft.destinations.some((choice) => exact(choice, row)) || !selectable(row)) return nothing;
  const allowed = draft.photo_destinations.some((choice) => exact(choice, row));
  if (!allowed && !selected) return html`<p class="quiet">${name}: Text only</p>`;
  const description = `printer-photo-warning-${row.id}`;
  return html`
    <p class="quiet" id=${description} data-photo-disclosure=${row.id}>
      Only hosted ntfy.sh supports photos. Anyone with the attachment link can see the photo while ntfy retains it,
      even without access to the topic. Prism3D cannot revoke a link that has been shared.
    </p>
    <label class="checkbox printers-settings-alert-row">
      <input type="checkbox" .checked=${selected} ?disabled=${busy || (!allowed && !selected)}
        aria-describedby=${description} @change=${() =>
          edit({
            ...draft,
            photos: selected
              ? draft.photos.filter((choice) => !exact(choice, row))
              : [...draft.photos, { id: row.id, revision: row.revision }],
          })}>
      <span>Include photos for ${name}</span>
    </label>`;
}
