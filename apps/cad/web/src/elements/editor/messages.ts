import { html, nothing, type TemplateResult } from "lit";
import { helpHref } from "../../../../../../shared/web/src/help/addresses";
import type { OpenDesign } from "../../open/open-design";
import type { Shown } from "../../open/worker-side";
import type { FaceRepair } from "./face-repair";
import { firstFailed } from "./failed";
import { readOnlyCard } from "./read-only";

const stoppedMessage = {
  memory: "CAD ran out of memory. Your design is safe.",
  fault: "CAD stopped because of a problem. Your design is safe.",
} as const;

/** Why a design can only be viewed. */
function limit({ state, unavailable }: Shown) {
  if (!unavailable) return undefined;
  const [first, ...others] = state.design.steps.filter(({ id }) => unavailable.includes(id));
  if (!first) return "It was saved in a newer format, so it can’t be changed here.";
  const steps = others.length ? `${others.length + 1} of its steps` : `the ${first.name} step`;
  return `This version can’t rebuild ${steps}, so the design can’t be changed here.`;
}

function viewOnly(shown: Shown) {
  const reason = limit(shown);
  if (!reason) return nothing;
  return html`
    <div class="cad-editor-message" role="note">
      <h2 class="cad-editor-section-title">View only · This design needs a newer version of Prism3D.</h2>
      <p class="cad-editor-reason">${reason}</p>
    </div>`;
}

function notKept({ isAtRisk }: OpenDesign) {
  if (!isAtRisk) return nothing;
  return html`
    <div class="cad-editor-message" role="alert">
      <h2 class="cad-editor-section-title">This browser can’t keep your changes.</h2>
      <p class="cad-editor-reason">They are lost when you close the design or this tab.</p>
    </div>`;
}

const canUndo = (design: OpenDesign) => design.shown.canUndo && !design.editing?.readOnly;

function undo(design: OpenDesign) {
  if (!canUndo(design)) return nothing;
  return html`
    <button type="button" data-action="secondary" @click=${design.undo}>Undo</button>
    <span class="cad-editor-note">Put back the last change</span>`;
}

function updating(design: OpenDesign) {
  const { steps } = design.shown.state.design;
  // Only the engine starts for an empty design.
  if (!steps.length) return nothing;
  const at = Math.max(1, steps.findIndex(({ id }) => id === design.shown.step) + 1);
  return html`
    <div class="cad-editor-message" role="group" aria-label="Update">
      <div class="cad-editor-heading">
        <h2 class="cad-editor-section-title">Updating, step ${at} of ${steps.length}</h2>
        <a class="cad-editor-help" href=${helpHref("cad.updating")}>Help</a>
      </div>
      <progress class="cad-editor-progress" aria-label="Updating" value=${at} max=${steps.length}></progress>
      <div class="cad-editor-choices">
        ${undo(design)}
        <button type="button" data-action="secondary" @click=${() => design.pause()}>Stop</button>
        <span class="cad-editor-note">Keep the change, update the model later</span>
      </div>
    </div>`;
}

function outOfDate(design: OpenDesign) {
  return html`
    <div class="cad-editor-message" role="status" aria-label="Update">
      <div class="cad-editor-heading">
        <h2 class="cad-editor-section-title">Out of date</h2>
        <button type="button" data-action="primary" @click=${() => design.retry()}>Update</button>
      </div>
      <p class="cad-editor-reason">The model doesn’t show your latest changes.</p>
    </div>`;
}

function stopped(design: OpenDesign, reason: keyof typeof stoppedMessage) {
  const canChange = reason === "memory" && !design.editing?.readOnly;
  return html`
    <div class="cad-editor-message" role="alert">
      <h2 class="cad-editor-section-title">${stoppedMessage[reason]}</h2>
      <div class="cad-editor-choices">
        <button type="button" data-action="primary" @click=${() => design.retry()}>Try again</button>
        ${undo(design)}
      </div>
      ${canChange ? html`<p class="cad-editor-reason">Changing a size or step also tries again.</p>` : nothing}
    </div>`;
}

function repairButton(repair: FaceRepair) {
  if (repair.phase)
    return html`<button type="button" class="cad-editor-repair-cancel" data-action="secondary"
      ?disabled=${repair.phase === "applying"}
      @click=${repair.cancel}>Cancel</button>`;
  if (!repair.offer) return nothing;
  return html`<button type="button" class="cad-editor-repair-start" data-action="primary"
    @click=${repair.start}>Choose face</button>`;
}

function failed({ shown, drawing }: OpenDesign, repair: FaceRepair) {
  const step = firstFailed(shown);
  if (!step) return nothing;
  const caution = repair.drawing
    ? "The model just before this step is shown."
    : drawing.bodies.length
      ? "The last good model is shown."
      : "";
  const prompt = repair.offer ? "Choose another face." : "";
  const reason = [step.reason, prompt, caution].filter(Boolean).join(" ");
  const problem =
    repair.problem &&
    {
      face: "CAD couldn’t use that face. Try another flat face.",
      preview: "CAD couldn’t show the faces for this step.",
    }[repair.problem];
  return html`
    <div class="cad-editor-message" role="status" aria-label="Failed step" ?data-repairing=${!!repair.phase}>
      <div class="cad-editor-heading">
        <h2 class="cad-editor-section-title cad-editor-failed">${step.name} failed.</h2>
        ${repairButton(repair)}
      </div>
      <p class="cad-editor-reason">${reason}</p>
      ${problem ? html`<p class="cad-editor-reason" role="alert">${problem}</p>` : nothing}
    </div>`;
}

function build(design: OpenDesign, isSlow: boolean, repair: FaceRepair) {
  const { shown } = design;
  if (shown.stopped) return stopped(design, shown.stopped);
  if (shown.isPaused) return outOfDate(design);
  return isSlow ? updating(design) : failed(design, repair);
}

/** What the person has to know of the design now, over the view. `isSlow` when a rebuild takes long. */
export function messages(
  design: OpenDesign,
  isSlow: boolean,
  edit: () => void,
  repair: FaceRepair,
  notice: TemplateResult | typeof nothing = nothing,
) {
  return html`
    <div class="cad-editor-messages">
      ${notice} ${viewOnly(design.shown)} ${build(design, isSlow, repair)} ${notKept(design)}
      ${readOnlyCard(design, design.editing?.readOnly, edit)}
    </div>`;
}
