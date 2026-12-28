import { html } from "lit";
import type { JobAlerts } from "../../settings/job-alerts";
import { progressEvents } from "../../settings/job-progress";

interface DraftEditor {
  readonly id: string;
  readonly draft: JobAlerts;
  readonly busy: boolean;
  readonly edit: (draft: JobAlerts) => void;
}

const progressLabels = {
  milestones_enabled: "Progress milestones",
  near_end_enabled: "Approaching completion",
  bambu_error_enabled: "Bambu error",
};

export function fixedEventToggles({ draft, busy, edit, id }: DraftEditor) {
  const hint = `${id}-plate-check-disclosure`;
  return html`
    ${progressEvents.map(
      (event) => html`<label class="checkbox printers-settings-alert-row">
      <input type="checkbox" ?disabled=${busy} .checked=${draft.progress[event]}
        @change=${() => edit({ ...draft, progress: { ...draft.progress, [event]: !draft.progress[event] } })}>
      <span>${progressLabels[event]}</span>
    </label>`,
    )}
    <label class="checkbox printers-settings-alert-row">
      <input type="checkbox" aria-label="Possible plate obstruction" aria-describedby=${hint}
        .checked=${draft.plate_check_enabled} ?disabled=${busy}
        @change=${() => edit({ ...draft, plate_check_enabled: !draft.plate_check_enabled })}>
      <span>Possible plate obstruction<span class="printers-settings-note" id=${hint} data-plate-check-disclosure>
        Notify when an eligible manual or Bambu preparation check detects a possible plate obstruction.
        Hosted ntfy.sh recipients that have photos enabled may receive the exact frame checked.
        Anyone with the attachment link can open it while ntfy retains the photo.
        Home Assistant and custom ntfy destinations receive text only.
      </span></span>
    </label>`;
}
