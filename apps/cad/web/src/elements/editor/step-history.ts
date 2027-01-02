import { html, nothing, type ReactiveController } from "lit";
import type { Step } from "../../design/design";
import { DrawStore } from "../../open/drawing";
import type { OpenDesign } from "../../open/open-design";
import type { Picked } from "../../select/parts";
import type { CadEditor } from "./editor";
import { selectionNames } from "./selected";
import type { Target } from "./step-action-state";
import "./step-history.css";

interface Request {
  readonly open: OpenDesign;
  readonly seen: number;
  readonly step: Step;
  readonly index: number;
  readonly through: readonly Step[];
  readonly drawing?: DrawStore;
  readonly refused?: true;
}

export interface SketchInsertion {
  readonly before: string;
  readonly seen: number;
  readonly drawing: DrawStore;
}

function currentDrawing(open: OpenDesign, seen: number) {
  const { state, view, stopped, unavailable, isBuilding } = open.shown;
  return state.number === seen && view?.number === seen && !stopped && !unavailable && !isBuilding;
}

function historyIndex({ open, step, revision }: Target) {
  if (!currentDrawing(open, revision)) return -1;
  const { steps } = open.shown.state.design;
  // Draft status can republish the same revision with new step objects.
  const at = steps.findIndex(({ id }) => id === step.id);
  return at < steps.length - 1 ? at : -1;
}

/** A temporary comparison view with its own drawing and selection, never the saved output. */
export class StepHistoryPreview implements ReactiveController {
  #request: Request | undefined;

  constructor(private readonly host: CadEditor) {
    host.addController(this);
  }

  get active() {
    return this.#request !== undefined;
  }

  get drawing() {
    return this.#request?.drawing;
  }

  get index() {
    return this.drawing && this.#request?.index;
  }

  get sketches() {
    const request = this.#request;
    return request?.drawing ? request.open.sketches.visible(request.through) : [];
  }

  get insertion(): SketchInsertion | undefined {
    const request = this.#request;
    if (!request?.drawing || !this.#current(request)) return undefined;
    const { open, index, seen, drawing } = request;
    if (open.editing?.readOnly || open.agent.busy) return undefined;
    const before = open.shown.state.design.steps[index + 1]?.id;
    return before ? { before, seen, drawing } : undefined;
  }

  allowsFace(part: Picked | undefined) {
    return part?.kind === "face" && !!this.insertion && !this.host.sketching;
  }

  status() {
    const request = this.#request;
    if (!request) return undefined;
    const { open, drawing } = request;
    const picked = drawing?.selection.picked;
    const face = picked?.length === 1 ? picked[0] : undefined;
    const text = face && drawing ? selectionNames(open.shown, drawing).fullName(face) : "Earlier model";
    return html`<p class="cad-editor-selection" role="status" aria-label="History selection">${text}</p>`;
  }

  hostUpdate() {
    const request = this.#request;
    if (request && !this.#current(request)) this.#request = undefined;
  }

  hostDisconnected() {
    this.#request = undefined;
  }

  #current({ open, seen }: Request) {
    return this.host.design === open && currentDrawing(open, seen);
  }

  menuAction(target: Target, close: () => void) {
    if (historyIndex(target) < 0) return undefined;
    return () => {
      close();
      void this.#show(target);
    };
  }

  async #show(target: Target) {
    const index = historyIndex(target);
    if (index < 0) return;
    const { open, step, revision: seen } = target;
    const request = { open, step, seen, index, through: open.shown.state.design.steps.slice(0, index + 1) };
    this.#request = request;
    this.host.requestUpdate();
    void this.host.updateComplete.then(() => {
      if (this.#request?.step === step) this.host.querySelector<HTMLElement>(".cad-editor-latest-step")?.focus();
    });
    const packet = await open.drawAfterStep(request.seen, step.id).catch(() => undefined);
    if (request !== this.#request || !this.#current(request)) return;
    const drawing = new DrawStore();
    drawing.receive(packet);
    this.#request = drawing.status === "ready" ? { ...request, drawing } : { ...request, refused: true };
    this.host.requestUpdate();
  }

  close = () => {
    const request = this.#request;
    if (!request) return;
    this.#request = undefined;
    this.host.requestUpdate();
    void this.host.updateComplete.then(() => {
      if (this.active || !this.#current(request)) return;
      this.host.querySelector<HTMLElement>(`[data-step-actions="${CSS.escape(request.step.id)}"]`)?.focus();
    });
  };

  escape(event: KeyboardEvent) {
    if (event.key !== "Escape" || !this.active) return false;
    this.close();
    return true;
  }

  render() {
    const request = this.#request;
    if (!request) return nothing;
    const { index, step, drawing, refused, open } = request;
    const count = open.shown.state.design.steps.length - index - 1;
    const number = String(index + 1).padStart(2, "0");
    return html`<section class="cad-editor-history-card" aria-label="Step history preview">
      <h2 class="cad-editor-section-title" aria-live="polite">
        ${drawing ? `Viewing after step ${number}` : refused ? "Earlier model is unavailable" : `Loading step ${number}…`}
      </h2>
      <p>${step.name}${drawing ? ` · ${count} later ${count === 1 ? "step is" : "steps are"} not shown.` : ""}</p>
      <p class="cad-editor-inspection-note">
        ${
          drawing
            ? "Choose Sketch to insert an outline here. Pick a flat face first to sketch on it. Later steps stay in the list."
            : "The latest model stays in view."
        }
      </p>
      <button class="cad-editor-latest-step" type="button" data-action="primary" @click=${this.close}>Return to latest</button>
    </section>`;
  }
}
