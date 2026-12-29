import { html, nothing, type TemplateResult } from "lit";
import type { CompletedSlice } from "../../server/results";
import type { ServerSlice } from "../../server/slice";
import { serverName } from "../../server/wire";

export const plateLabel = (number: number) => `Plate ${String(number).padStart(2, "0")}`;

export function sliceStatus(slice: ServerSlice | undefined, number: number) {
  const screen = slice?.plateScreen(number);
  if (screen?.status === "preparing") return "Preparing";
  if (screen?.status === "tracking" && screen.offline) return "Reconnecting";
  const state = screen?.status === "tracking" ? screen.job?.state : undefined;
  if (state?.status === "running") return `Slicing · ${state.progress}%`;
  if (screen?.status === "tracking" && (!state || state.status === "waiting")) return "Waiting on the server";
  const result = slice?.resultStatus(number);
  if (result === "ready") return "Sliced";
  if (result === "stale") return "Profile changed";
  if (result === "expired" || state?.status === "unavailable") return "Expired";
  return state?.status === "cancelled" ? "Canceled" : "Not sliced";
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
  if (state?.status === "sliced") return nothing;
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

export function serverPanel(
  slice: ServerSlice | undefined,
  selected: number | undefined,
  download: TemplateResult | typeof nothing,
) {
  if (!slice || selected === undefined) return nothing;
  const screen = slice.screen;
  const foreground = slice.foreground;
  const target = slice.selectedResult;
  const hasOtherOperation = foreground.status !== "idle" && foreground.number !== selected;
  if (screen.status === "idle" && !hasOtherOperation && download === nothing) return nothing;
  const resultStatus = slice.resultStatus(selected);
  return html`<section class="slicer-page-server-panel" aria-label="Server slicing" aria-live="polite">
    ${hasOtherOperation ? slicePanel(slice, foreground) : nothing}
    ${screen.status !== "idle" ? slicePanel(slice, screen) : nothing}
    ${target ? selectedResult(target, screen) : resultUnavailable(selected, resultStatus)}
    ${
      target || download !== nothing
        ? html`<div class="slicer-page-server-actions">${download}${
            target?.result.format === "gcode"
              ? html`<button type="button" data-action="primary" data-preview-slice
              @click=${() => void slice.openPreview()}>Preview</button>`
              : nothing
          }</div>`
        : nothing
    }
  </section>`;
}

function selectedResult(target: CompletedSlice, screen: ServerSlice["screen"]) {
  const latest = screen.status === "tracking" && screen.job?.state.status === "sliced";
  return html`<p>${plateLabel(target.number)} ${latest ? "sliced on the server" : "· Last successful server slice"}</p>
    ${target.result.messages.map(({ text, level }) => html`<p>${level === "warning" ? "Warning" : "Note"}: ${text}</p>`)}`;
}

function resultUnavailable(number: number, status: ReturnType<ServerSlice["resultStatus"]>) {
  if (status === "stale") {
    return html`<p data-result-status=${status}>${plateLabel(number)} was sliced with a different profile. Return to that profile or slice again.</p>`;
  }
  if (status === "expired") {
    return html`<p data-result-status=${status}>${plateLabel(number)}’s result has expired. Slice again to make a new result.</p>`;
  }
  return nothing;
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

export function serverPreviewStatus(slice: ServerSlice) {
  if (slice.preview?.status === "opening") return html`<p role="status">Opening the sliced plate…</p>`;
  return html`<p role="status">This toolpath can’t be shown in the browser. You can still download the result.</p>`;
}
