import { html, nothing } from "lit";
import type { OpenModel, OpenResult } from "../../open/open-model";
import type { ToolpathFailure } from "../../toolpath/format";
import type { Recovery } from "./file-cards";

type PreviewError = ToolpathFailure | "library-access" | "library-unavailable" | "capacity" | "failed";
const cannotRead = "Can’t read this file";
const cannotShow = "This browser can’t show the entire toolpath.";
const reading = [cannotRead, "Choose another copy, or download the original."] as const;
const deviceReading = [cannotRead, "The toolpath data is damaged. Choose another copy."] as const;
const large = ["Preview too large", `${cannotShow} You can still download the original.`] as const;
const deviceLarge = ["Preview too large", `${cannotShow} The file on this device hasn’t changed.`] as const;

const errors: Record<PreviewError, readonly [string, string]> = {
  "toolpath-invalid": reading,
  "toolpath-unreadable": [cannotRead, "It may have been moved or its drive disconnected."],
  "toolpath-unsupported": ["Can’t preview this toolpath", "This file uses G-code this preview doesn’t support."],
  "toolpath-empty": ["No layers to preview", "This file contains no supported deposited lines."],
  "toolpath-large": large,
  capacity: large,
  "library-access": [
    "Revision unavailable",
    "This revision is no longer available to you, or Library no longer has its original file.",
  ],
  "library-unavailable": ["Couldn’t read this revision", "Library couldn’t send this revision. Try again later."],
  failed: ["Can’t open preview", "The preview couldn’t start. Try again or choose another file."],
};

const deviceErrors: Partial<Record<OpenResult["status"], readonly [string, string]>> = {
  "toolpath-invalid": deviceReading,
  "toolpath-large": deviceLarge,
  capacity: deviceLarge,
};

export function openingToolpath(model: OpenModel, back: () => void) {
  const revision = model.library?.saved.revision;
  return html`<section class="slicer-page-card">
    <h2 class="slicer-page-heading">Opening preview</h2>
    <p class="slicer-page-caption"><bdi>${model.name}</bdi> · ${revision === undefined ? "This device" : `Revision ${revision}`}</p>
    <p class="slicer-page-note">${
      model.deviceToolpath
        ? "This file is already sliced. You can inspect its toolpaths, but you can’t edit it as a plate. Nothing was uploaded or printed."
        : "This file already contains toolpaths. It opens in preview, not in the plate editor. No print has started."
    }</p>
    <progress class="slicer-page-progress" aria-label="Opening preview"></progress>
    <button type="button" data-action="primary" @click=${back}>${model.deviceToolpath ? "Back to files" : "Back to Library"}</button>
  </section>`;
}

export function failedToolpath(status: OpenResult["status"], device: boolean, { choose, retry }: Recovery) {
  const error = Object.entries(errors).find(([key]) => key === status)?.[1];
  const message = device ? (deviceErrors[status] ?? error ?? deviceReading) : (error ?? reading);
  const canRetry = status === "library-unavailable" || status === "failed";
  return html`<section class="slicer-page-path-preview" aria-label="Toolpath preview" ?data-device-preview=${device}>
    <div class="slicer-page-path-stage">
      <div class="slicer-page-path-view">
        <section class="slicer-page-path-view-note" role="alert" data-error=${status}>
          <h2 class="slicer-page-path-heading">${message[0]}</h2>
          <p>${message[1]}</p>
          ${
            canRetry
              ? html`<button type="button" data-action="primary" data-preview-recovery @click=${retry}>Try again</button>`
              : nothing
          }
          <button type="button" data-action="secondary" ?data-preview-recovery=${!canRetry} @click=${choose}>Open another file</button>
        </section>
      </div>
      <aside class="slicer-page-path-results" aria-label="Results"><h2 class="slicer-page-path-heading">Preview only</h2><p>Preview unavailable</p></aside>
    </div>
    <footer class="slicer-page-status slicer-page-path-status"><span>Preview unavailable</span><span>Preview only</span></footer>
  </section>`;
}
