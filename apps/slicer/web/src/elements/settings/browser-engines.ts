import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { learnMore } from "../../../../../../shared/web/src/help/controls";

const reasons = {
  policy: "Restricted by host policy. You can’t enable this engine here.",
  build: "No browser build is available.",
  approval: "This browser build isn’t approved.",
  qualification: "This browser build hasn’t been qualified for a printer and nozzle.",
  browser: "This browser doesn’t support the available build.",
  missing: "This engine is no longer available. You can turn off your saved preference.",
} as const;

export interface BrowserEngineRow {
  readonly distributionId: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly restriction: keyof typeof reasons | null;
  readonly targets: readonly { readonly printer: string; readonly nozzleMicrons: number }[];
}

type BrowserEngineView =
  | { readonly status: "loading" }
  | { readonly status: "unavailable"; readonly retry: () => void }
  | {
      readonly status: "ready";
      readonly rows: readonly BrowserEngineRow[];
      readonly saving: boolean;
      readonly change: (id: string, enabled: boolean) => void;
    };

function description(row: BrowserEngineRow) {
  if (row.restriction) return reasons[row.restriction];
  return row.targets.map(({ printer, nozzleMicrons }) => `${printer} · ${nozzleMicrons / 1_000} mm`).join("; ");
}

function rowView(row: BrowserEngineRow, view: Extract<BrowserEngineView, { status: "ready" }>) {
  const unavailable = row.restriction !== null && !row.enabled;
  const nameId = `slicer-setting-engine-name-${row.distributionId}`;
  const detailsId = `slicer-setting-engine-details-${row.distributionId}`;
  return html`<li class="slicer-settings-row">
    <div class="slicer-settings-description">
      <strong class="slicer-settings-name" id=${nameId}>${row.name}</strong>
      <p class="slicer-settings-quiet" id=${detailsId}>${description(row)}</p>
    </div>
    <button type="button" class="switch" role="switch" aria-labelledby=${nameId} aria-describedby=${detailsId}
      data-engine-switch=${row.distributionId} aria-checked=${row.enabled}
      aria-disabled=${view.saving || unavailable} ?disabled=${unavailable}
      @click=${() => {
        if (!view.saving && !unavailable) view.change(row.distributionId, !row.enabled);
      }}></button>
  </li>`;
}

function emptyChoiceNote(rows: readonly BrowserEngineRow[]) {
  if (rows.some(({ enabled, restriction }) => enabled && !restriction)) return nothing;
  if (rows.some(({ enabled }) => enabled)) {
    return html`<p>None of your enabled browser engines can be used here. You can keep editing in Slicer.</p>`;
  }
  return html`<p>No browser engines enabled. You can keep editing. Turn on an allowed engine to choose it in Slicer.</p>`;
}

function engines(view: BrowserEngineView) {
  if (view.status === "loading") return html`<p role="status">Loading browser engine settings…</p>`;
  if (view.status === "unavailable") {
    return html`<p role="alert">Browser engine settings are unavailable.</p>
      <button type="button" class="chip" @click=${view.retry}>Try again</button>`;
  }
  if (!view.rows.length) return html`<p>No browser engines are available here. You can keep editing in Slicer.</p>`;
  return html`
    ${emptyChoiceNote(view.rows)}
    <ul class="slicer-settings-engines" aria-label="Browser engine choices">
      ${repeat(
        view.rows,
        ({ distributionId }) => distributionId,
        (row) => rowView(row, view),
      )}
    </ul>`;
}

export function browserEngineCard(view: BrowserEngineView, feedback: string) {
  return html`<section class="slicer-settings-card settings-page-card" id="browser-engines" tabindex="-1"
    aria-label="Browser engines">
    <header class="slicer-settings-header"><h2 class="slicer-settings-title">Browser engines</h2>
      ${learnMore("slicer.browser-engines")}</header>
    <p class="slicer-settings-quiet">Your profile · Choose which engines appear in your browser slice picker.
      Turning one on doesn’t install or load it, or change server slicing.</p>
    ${engines(view)}
    <p class="slicer-settings-feedback" aria-live="polite">${feedback}</p>
  </section>`;
}
