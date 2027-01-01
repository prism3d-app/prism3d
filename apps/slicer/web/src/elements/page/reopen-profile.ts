import type { BrowserSelection } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import type { EditorPlateId } from "../../open/editor-document";
import { selectionKey } from "../../open/editor-plan";
import type { OpenModel } from "../../open/open-model";
import { fileValues } from "../../settings/translation";
import { settingLink } from "./profile-options";

const offered = new WeakMap<OpenModel, Set<EditorPlateId>>();

/** An import review starts from metadata only. Never present it for the saved Prism3D overlay. */
export function firstImport(model: OpenModel, plate: EditorPlateId) {
  if (offered.get(model)?.has(plate) || !fileValues(model, plate)) return false;
  const plates = offered.get(model) ?? new Set<EditorPlateId>();
  plates.add(plate);
  offered.set(model, plates);
  return true;
}

/** The file retains exact references, never evidence of a live SDK check. */
export class ReopenProfile {
  readonly #pins = new Map<EditorPlateId, string>();
  readonly #verified = new Map<EditorPlateId, AbortSignal>();
  #current: EditorPlateId | undefined;

  constructor(model: OpenModel) {
    const shown = model.shown;
    if (shown.status !== "ready") return;
    for (const { id, plan } of shown.document?.plates ?? []) {
      if (plan?.selection) this.#pins.set(id, selectionKey(plan.selection));
    }
  }

  sync(plate: EditorPlateId | undefined, selection: BrowserSelection | null) {
    this.#current = plate && selection && this.#pins.get(plate) === selectionKey(selection) ? plate : undefined;
  }

  verified(plate: EditorPlateId, revision: AbortSignal | undefined) {
    if (revision) this.#verified.set(plate, revision);
  }

  reset() {
    this.#verified.clear();
  }

  get pending() {
    return !!this.#current && this.#verified.get(this.#current)?.aborted !== false;
  }

  missing(pin: BrowserSelection | null) {
    if (!pin || !this.#current) return nothing;
    return html`<p class="slicer-page-caption" data-profile-error="build">
      Saved build unavailable · <bdi>${pin.distributionId}</bdi> · ${pin.key.slice(0, 8)}.
      The original settings are kept. ${settingLink()}</p>`;
  }

  render(check: (event: Event) => void) {
    if (!this.#current) return nothing;
    if (!this.pending) return html`<span role="status">Saved profile verified</span>`;
    return html`<button class="chip" type="button" aria-haspopup="dialog" @click=${check}>Recheck saved profile</button>`;
  }
}
