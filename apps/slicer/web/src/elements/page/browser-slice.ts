import { html, nothing } from "lit";
import type { EngineChoices } from "../../availability/preferences";
import { localJobsFor } from "../../local/jobs";
import type { EditorPlateId } from "../../open/editor-document";
import type { OpenModel } from "../../open/open-model";
import { reasonText } from "./profile-options";
import { plateLabel } from "./server-slice";

type Jobs = ReturnType<typeof localJobsFor>;
type Refusal = Extract<ReturnType<Jobs["state"]>, { status: "refused" }>;

function failure(state: Refusal) {
  if (state.reason === "cancelled") return "Slicing canceled.";
  if (state.reason === "timeout") return "The browser engine took too long. Try again.";
  if (state.reason === "engine" || state.reason === "unavailable")
    return "Couldn’t load or run this engine. If you’re offline, reconnect and retry.";
  if (state.reason === "too-large") return "This plate is too large for the browser engine.";
  return reasonText(state.reason);
}

/** Controls attach to the model's existing job, never to a copy of the picker rows. */
export class BrowserSlice {
  readonly #jobs: Jobs;
  readonly close: () => void;

  constructor(
    private readonly model: OpenModel,
    private readonly update: () => void,
  ) {
    this.#jobs = localJobsFor(model);
    this.close = this.#jobs.subscribe(update);
  }

  get busy() {
    return this.#jobs.busy;
  }

  action(plate: EditorPlateId, blocked: boolean, choices: () => EngineChoices | undefined) {
    const running = this.#jobs.runningPlate;
    const retry = this.#jobs.state(plate).status === "refused";
    const stamp = this.model.editStamp;
    const activate = () => {
      if (running) {
        if (this.#jobs.runningPlate === running) this.#jobs.cancel();
        return;
      }
      const current = choices();
      if (!current || stamp !== this.model.editStamp) return this.update();
      void this.#jobs.start(plate, current);
    };
    return html`<button type="button" data-action=${running ? "secondary" : "primary"}
      aria-describedby="slicer-build-volume-status" ?disabled=${!running && blocked} @click=${activate}>
      ${running ? "Cancel" : retry ? "Retry on this device" : "Slice on this device"}
    </button>`;
  }

  status(plate: EditorPlateId) {
    const id = this.#jobs.runningPlate ?? plate;
    const state = this.#jobs.state(id);
    const prior = this.#jobs.previous(id);
    if (state.status === "idle" && !prior) return nothing;
    const number = this.model.plates.find((entry) => entry.id === id)?.number;
    if (!number) return nothing;
    return html`<div class="slicer-page-browser-progress" role="status" aria-live="polite" aria-atomic="true"
      data-result=${state.status === "idle" ? "stale" : state.status}>
      <span>${plateLabel(number)}</span>
      ${state.status !== "idle" ? this.#message(state) : nothing}
      ${prior ? html`<span>Out of date · ${prior.distribution.id} ${prior.distribution.release} · ${prior.profiles.process.id}. Slice again.</span>` : nothing}
    </div>`;
  }

  #message(state: Exclude<ReturnType<Jobs["state"]>, { status: "idle" }>) {
    if (state.status === "complete") return html`<span>Sliced on this device</span>`;
    if (state.status === "refused")
      return html`<span data-error=${state.reason}>${failure(state)} Nothing was uploaded.</span>`;
    if (state.percent === null) return html`<span>Loading browser engine…</span>`;
    return html`<span>Slicing on this device · ${state.percent}%</span>
      <progress class="slicer-page-progress" max="100" value=${state.percent} aria-label="Slicing progress"></progress>`;
  }
}
