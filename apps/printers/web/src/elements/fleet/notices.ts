import type { ReadValue } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { printerHref } from "../../fleet-data/links";
import type { Printer } from "../../fleet-data/printers";
import { FleetReadError } from "../../fleet-data/resources";
import type { CameraPreferences } from "../../settings/preferences";

type Options = {
  fleet: ReadValue<Printer[]> | undefined;
  note: string | undefined;
  privateFailed: boolean;
  pollFailed: boolean;
  camera: ReadValue<CameraPreferences | null> | undefined;
  maxFps: number | null;
  retryPrivate: () => void;
  retryCamera: () => void;
};

export function fleetNotices({
  fleet,
  note,
  privateFailed,
  pollFailed,
  camera,
  maxFps,
  retryPrivate,
  retryCamera,
}: Options) {
  const failed = fleet?.status === "failed" && !(fleet.error instanceof FleetReadError && fleet.error.status === 401);
  return html`
    ${failed ? html`<p class="banner" role="alert">The printer list could not be read.${fleet.data ? " Showing the last saved readings." : ""}</p>` : nothing}
    ${note ? html`<p class="banner" role="alert">${note}</p>` : nothing}
    ${
      privateFailed
        ? html`<p class="banner" role="alert" data-error="prusa_list_unavailable">
      Could not load your Prusa Connect printers. <button type="button" class="link" @click=${retryPrivate}>Try again</button>
    </p>`
        : nothing
    }
    ${pollFailed ? html`<p class="banner" role="alert">Prusa Connect could not update. Showing the last saved status.</p>` : nothing}
    ${
      camera?.status === "failed"
        ? html`<p class="banner" role="alert">
      Could not read the Cameras settings. Feeds you open in Cards or Compact
      ${maxFps ? `are limited to ${maxFps} fps.` : "use the Original frame rate."}
      <button type="button" class="link" @click=${retryCamera}>Try again</button>
    </p>`
        : nothing
    }`;
}

export function fleetHeading(host: HTMLElement, admin: boolean, fleet: Options["fleet"], add: () => void) {
  const history = fleet?.status === "ready" && fleet.data.some((printer) => printer.print_readings === true);
  const openHistory = () => host.dispatchEvent(new Event("printers-history-open", { bubbles: true, composed: true }));
  return html`<header class="heading printers-fleet-heading">
    <div><h1>Printers</h1><p class="printers-fleet-description">A live view of the machines in your workshop.</p></div>
    ${
      history || admin
        ? html`<div class="printer-actions printers-fleet-actions">
      ${history ? html`<button type="button" class="chip printers-fleet-history" @click=${openHistory}>Print history</button>` : nothing}
      ${admin ? adminActions(printerHref(host.ownerDocument, "/timelapses"), add) : nothing}
    </div>`
        : nothing
    }
  </header>`;
}

function adminActions(timelapses: string, add: () => void) {
  return html`<a class="link-chip" href=${timelapses}>Timelapses</a>
    <button type="button" class="printers-fleet-add" aria-label="Add printer" @click=${add}>
      <span class="printers-fleet-long">Add printer</span><span class="printers-fleet-short">+ Add</span>
    </button>`;
}
