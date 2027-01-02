import { html, nothing, type TemplateResult } from "lit";
import type { EditorPlateId } from "../../open/editor-document";
import type { OpenModel } from "../../open/open-model";
import type { CompletedSlice } from "../../server/results";
import type { ServerSlice } from "../../server/slice";
import { type JobState, serverName } from "../../server/wire";

export const plateLabel = (number: number) => `Plate ${String(number).padStart(2, "0")}`;

type SliceActionPlate = {
  readonly selected?: { readonly id: EditorPlateId; readonly sourceNumber: number | null } | undefined;
  readonly hasPartEdits?: boolean | undefined;
  readonly model: Pick<OpenModel, "plans">;
  readonly volume: { readonly pendingOrOutside: boolean };
};

export function startSliceButton(slice: ServerSlice, context: SliceActionPlate | undefined, focusConsent: () => void) {
  if (!context || !slice.choices.entries.length) return nothing;
  const { selected: plate, model, hasPartEdits } = context;
  if (plate?.sourceNumber == null) return nothing;
  if (model.plans.hasDraft(plate.id) || model.plans.hasAssignments(plate.id))
    return html`<span class="slicer-page-caption" role="status">Fixed server profiles can’t apply these print or filament edits.</span>`;
  if (hasPartEdits)
    return html`<span class="slicer-page-caption" role="status">Server slicing isn’t available for this edited plate yet.</span>`;
  const confirm = () => {
    focusConsent();
    slice.confirm(plate.id);
  };
  return html`<button type="button" data-action="primary" data-start-slice
    ?disabled=${!slice.choices.selected || slice.busy || context.volume.pendingOrOutside}
    aria-describedby="slicer-build-volume-status" @click=${confirm}>Slice</button>`;
}

const resultLabels = { ready: "Sliced", stale: "Profile changed", expired: "Expired" } as const;

export function sliceStatus(slice: ServerSlice | undefined, plate: EditorPlateId) {
  if (!slice) return "Not sliced";
  const screen = slice.plateScreen(plate);
  const active = pendingLabel(screen);
  if (active) return active;
  const result = slice.resultStatus(plate);
  if (result !== "incomplete") return resultLabels[result];
  return terminalLabel(screen.status === "tracking" ? screen.job?.state.status : undefined);
}

function pendingLabel(screen: ServerSlice["screen"]) {
  if (screen.status === "preparing") return "Preparing";
  if (screen.status !== "tracking") return undefined;
  if (screen.offline) return "Reconnecting";
  const state = screen.job?.state;
  if (!state || state.status === "waiting") return "Waiting on the server";
  return state.status === "running" ? `Slicing · ${state.progress}%` : undefined;
}

function terminalLabel(state: JobState["status"] | undefined) {
  if (state === "unavailable") return "Expired";
  return state === "cancelled" ? "Canceled" : "Not sliced";
}

export function serverChoice(slice: ServerSlice) {
  const { entries, selected } = slice.choices;
  if (entries.length === 0) return nothing;
  const index = selected ? entries.indexOf(selected) : -1;
  const choose = ({ currentTarget }: Event) => {
    if (currentTarget instanceof HTMLSelectElement) slice.choose(Number(currentTarget.value));
  };
  return html`<select class="text-field slicer-page-server-profile" aria-label="Server profile"
      .value=${String(index)} ?disabled=${slice.busy} @change=${choose}>
        ${index === -1 ? html`<option value="-1">Choose a server profile</option>` : nothing}
        ${entries.map(
          (offer, i) => html`<option .value=${String(i)} ?selected=${i === index}>
            ${offer.settings.profiles.process} · ${serverName[offer.server]} · ${offer.target.model}
          </option>`,
        )}
      </select>`;
}

function refusal(code: string) {
  switch (code) {
    case "outside-volume":
      return "Slicing blocked. Move the parts inside the checked build volume and try again.";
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

function consent(slice: ServerSlice, { editorPlate, number }: Extract<ServerSlice["screen"], { status: "confirm" }>) {
  return html`<p>${plateLabel(number)} and its slicing settings will go to your Prism3D server. They aren’t saved to Library.
      Temporary copies are deleted 24 hours after slicing ends.</p>
    <div class="slicer-page-server-actions">
      <button type="button" data-action="secondary" data-dismiss-slice @click=${() => slice.dismiss()}>Cancel</button>
      <button type="button" data-action="primary" data-confirm-slice @click=${() => void slice.start(editorPlate)}>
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
  selected: { readonly id: EditorPlateId; readonly number: number } | undefined,
  download: TemplateResult | typeof nothing,
  plates: readonly { readonly id: EditorPlateId; readonly number: number }[],
) {
  if (!slice || selected === undefined) return nothing;
  const screen = slice.screen;
  const foreground = slice.foreground;
  const hasOtherOperation = foreground.status !== "idle" && foreground.editorPlate !== selected.id;
  if (screen.status === "idle" && !hasOtherOperation && download === nothing) return nothing;
  return html`<section class="slicer-page-server-panel" aria-label="Server slicing" aria-live="polite">
    ${hasOtherOperation ? slicePanel(slice, displayScreen(foreground, plates)) : nothing}
    ${slicePanel(slice, displayScreen(screen, plates))}
    ${resultPanel(slice, selected, screen, download)}
  </section>`;
}

function displayScreen(
  screen: ServerSlice["screen"],
  plates: readonly { readonly id: EditorPlateId; readonly number: number }[],
): ServerSlice["screen"] {
  if (!("number" in screen)) return screen;
  return { ...screen, number: plates.find(({ id }) => id === screen.editorPlate)?.number ?? screen.number };
}

function resultPanel(
  slice: ServerSlice,
  selected: { readonly id: EditorPlateId; readonly number: number },
  screen: ServerSlice["screen"],
  download: TemplateResult | typeof nothing,
) {
  const target = slice.selectedResult;
  const details = target
    ? selectedResult(target, screen, selected.number)
    : resultUnavailable(selected.number, slice.resultStatus(selected.id));
  return html`${details}${resultActions(slice, target, download)}`;
}

function resultActions(
  slice: ServerSlice,
  target: CompletedSlice | undefined,
  download: TemplateResult | typeof nothing,
) {
  if (!target && download === nothing) return nothing;
  return html`<div class="slicer-page-server-actions">${download}${
    target?.result.format === "gcode"
      ? html`<button type="button" data-action="primary" data-preview-slice
          @click=${() => void slice.openPreview()}>Preview</button>`
      : nothing
  }</div>`;
}

function selectedResult(target: CompletedSlice, screen: ServerSlice["screen"], number: number) {
  const latest = screen.status === "tracking" && screen.job?.state.status === "sliced";
  return html`<p>${plateLabel(number)} ${latest ? "sliced on the server" : "· Last successful server slice"}</p>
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

function slicePanel(slice: ServerSlice, screen: ServerSlice["screen"]) {
  switch (screen.status) {
    case "idle":
      return nothing;
    case "confirm":
      return consent(slice, screen);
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
