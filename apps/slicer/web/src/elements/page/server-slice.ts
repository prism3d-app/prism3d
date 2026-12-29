import { html, nothing } from "lit";
import type { ServerSlice } from "../../server/slice";
import { serverName } from "../../server/wire";

export const plateLabel = (number: number) => `Plate ${String(number).padStart(2, "0")}`;

function label(slice: ServerSlice, number: number) {
  const screen = slice.screen;
  if (screen.status === "idle" || screen.status === "confirm" || screen.number !== number) return "Not sliced";
  if (screen.status === "preparing") return "Preparing";
  if (screen.status === "failed") return "Not sliced";
  const state = screen.job?.state;
  if (state?.status === "running") return `Slicing · ${state.progress}%`;
  if (state?.status === "sliced") return "Sliced";
  if (state?.status === "cancelled") return "Canceled";
  if (state?.status === "failed" || state?.status === "unavailable") return "Not sliced";
  return "Waiting on the server";
}

export function sliceStatus(slice: ServerSlice | undefined, number: number) {
  return slice ? label(slice, number) : "Not sliced";
}

export function serverChoice(slice: ServerSlice) {
  const { entries, selected } = slice.choices;
  if (entries.length === 0) return nothing;
  const index = selected ? entries.indexOf(selected) : -1;
  const choose = ({ currentTarget }: Event) => {
    if (currentTarget instanceof HTMLSelectElement) slice.choose(Number(currentTarget.value));
  };
  return html`<div class="slicer-page-setting">
    <dt class="slicer-page-caption"><label for="slicer-server-profile">Slicer</label></dt>
    <dd class="slicer-page-setting-value">
      <select id="slicer-server-profile" .value=${String(index)} ?disabled=${slice.busy} @change=${choose}>
        ${index === -1 ? html`<option value="-1">Choose a server profile</option>` : nothing}
        ${entries.map(
          (offer, i) => html`<option .value=${String(i)} ?selected=${i === index}>
            ${serverName[offer.server]} · Server${entries.length > 1 ? ` · ${offer.target.model}` : ""}
          </option>`,
        )}
      </select>
    </dd>
  </div>`;
}

function refusal(code: string) {
  switch (code) {
    case "unsupported":
      return "This plate contains geometry or features that can’t be prepared for server slicing.";
    case "limit":
    case "too-large":
      return "This plate is too large to slice on the server.";
    case "profile_changed":
    case "unavailable":
      return "This server profile is no longer available. Choose a supported profile and try again.";
    case "busy":
      return "The server is busy. Try again later.";
    case "not_found":
      return "The server couldn’t find this slice job. Check your connection before starting another.";
    case "no_space":
    case "disk_full":
      return "The server ran out of space while slicing.";
    case "invalid_input":
      return "The slicer couldn’t use the plate. Check the model and placement.";
    case "timeout":
    case "upload_timeout":
      return "The server slice took too long.";
    default:
      return "The server couldn’t finish slicing this plate.";
  }
}

function consent(slice: ServerSlice, number: number) {
  return html`<p>${plateLabel(number)} and its slicing settings will go to your Prism3D server. They aren’t saved to Library.
      Temporary copies are deleted 24 hours after slicing ends.</p>
    <div class="slicer-page-server-actions">
      <button type="button" data-action="secondary" data-dismiss-slice @click=${() => slice.dismiss()}>Cancel</button>
      <button type="button" data-action="primary" data-confirm-slice @click=${() => void slice.start(number)}>
        Slice on your Prism3D server
      </button>
    </div>`;
}

function tracking(slice: ServerSlice, screen: Extract<ServerSlice["screen"], { status: "tracking" }>) {
  const { number, job } = screen;
  const state = job?.state;
  if (screen.offline) return html`<p>Reconnecting to ${plateLabel(number)}’s slice job…</p>`;
  if (state?.status === "sliced") {
    return html`<p>${plateLabel(number)} sliced on the server</p>
      ${state.result.messages.map(({ text, level }) => html`<p>${level === "warning" ? "Warning" : "Note"}: ${text}</p>`)}
      <div class="slicer-page-server-actions">
        ${resultDownload(slice)}
        ${
          state.result.format === "gcode"
            ? html`<button type="button" data-action="primary" data-preview-slice
                @click=${() => void slice.openPreview()}>Preview</button>`
            : nothing
        }
      </div>`;
  }
  if (state?.status === "failed") return html`<p role="alert" data-error=${state.reason}>${refusal(state.reason)}</p>`;
  if (state?.status === "cancelled") return html`<p>${plateLabel(number)} slicing canceled.</p>`;
  if (state?.status === "unavailable")
    return html`<p>The result is no longer available. Slice again to make a new result.</p>`;
  return html`<p>${plateLabel(number)} · ${state?.status === "running" ? `Slicing · ${state.progress}%` : "Waiting on the server"}</p>
    <div class="slicer-page-server-actions">
      ${state?.status === "running" ? html`<progress class="slicer-page-progress" max="100" value=${state.progress} aria-label="Slicing progress"></progress>` : nothing}
      ${
        job
          ? html`<button type="button" data-action="secondary" ?disabled=${slice.cancelling}
        @click=${() => void slice.cancel()}>Cancel</button>`
          : nothing
      }
    </div>`;
}

export function serverPanel(slice: ServerSlice | undefined, selected: number | undefined) {
  const screen = slice?.screen;
  if (!slice || !screen || screen.status === "idle" || (screen.status === "confirm" && selected !== screen.number)) {
    return nothing;
  }
  return html`<section class="slicer-page-server-panel" aria-label="Server slicing" aria-live="polite">
    ${slicePanel(slice, screen)}
  </section>`;
}

function slicePanel(slice: ServerSlice, screen: Exclude<ServerSlice["screen"], { status: "idle" }>) {
  switch (screen.status) {
    case "confirm":
      return consent(slice, screen.number);
    case "preparing":
      return html`<p>Preparing ${plateLabel(screen.number)}…</p>`;
    case "tracking":
      return tracking(slice, screen);
    case "failed":
      return html`<p role="alert" data-error=${screen.code}>${refusal(screen.code)}</p>`;
    default:
      return screen satisfies never;
  }
}

export function resultDownload(slice: ServerSlice) {
  const address = slice.download;
  const screen = slice.screen;
  if (!address || screen.status !== "tracking" || screen.job?.state.status !== "sliced") return nothing;
  const format = screen.job.state.result.format;
  const extension = format === "sliced_three_mf" ? "3mf" : format;
  return html`<a href=${address} download=${`Plate-${screen.number}.${extension}`} class="link-chip">Download</a>`;
}

export function serverPreviewStatus(slice: ServerSlice) {
  if (slice.preview?.status === "opening") return html`<p role="status">Opening the sliced plate…</p>`;
  return html`<p role="status">This toolpath can’t be shown in the browser. You can still download the result.</p>`;
}
