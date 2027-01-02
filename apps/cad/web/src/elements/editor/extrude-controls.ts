import { html, nothing } from "lit";
import type { Step } from "../../design/design";
import type { ProfileIssue } from "../../engine/profile";
import { bodyChoice, endControl, resultControl, targetControl } from "./cut-controls";
import { depthField, sideChoice, twoSideHint } from "./extrude-depth-view";
import type { CutTarget, Mode } from "./extrude-draft";
import { canChooseEnd, type Depth, type PickProfile, type PickTarget } from "./extrude-draft";
import { depthIssue, depthOf, hasExtent, type Side, usesBothDistances } from "./extrude-extent";
import { faceControls } from "./extrude-faces";
import { inside, type PreviewShape } from "./extrude-geometry";
import { outlineIssues } from "./line-workspace";
import { sizeIn, tools } from "./sketch-input";
import { sheetArea, sketchSheet } from "./sketch-sheet";
import "./extrude.css";

export interface Choice {
  readonly step: Step;
  readonly shape?: PreviewShape | undefined;
  readonly issue?: ProfileIssue;
}

export function extrudeStatus(message: string) {
  return html`<p class="cad-editor-selection">${message}</p>`;
}

// Clicking Cancel must not commit a changed depth by blurring its input first.
const keepDepthFocus = (event: PointerEvent) => event.preventDefault();

export function extrudeTool(begin: () => void, cancel: (() => void) | undefined, disabled: boolean) {
  return cancel
    ? html`<button type="button" class="chip" aria-pressed="true" ?disabled=${disabled}
        @pointerdown=${keepDepthFocus} @click=${cancel}>Cancel Extrude</button>`
    : html`<button type="button" class="chip cad-editor-extrude-start" ?disabled=${disabled}
        @click=${begin}>Extrude</button>`;
}

export function profileChoice(
  { choices, shown }: PickProfile,
  pointTo: (choice: Choice) => void,
  choose: (choice: Choice) => void,
  edit: (step: Step) => void,
) {
  const shape = shown?.shape;
  return html`
    ${
      shape
        ? html`<div class="cad-editor-extrude-sheet">
      ${sketchSheet({
        area: sheetArea(shape),
        plane: shape.plane,
        face: !!shape.face,
        moved: !!shape.frame,
        shape,
        corner: undefined,
        pending: false,
        sizeOnRelease: false,
        click: (point, pixelsPerMm) => {
          if (inside(shape, point, pixelsPerMm)) choose(shown);
        },
        move: () => undefined,
      })}
    </div>`
        : nothing
    }
    <section class="cad-editor-extrude-card" aria-label="Choose an extrusion profile">
      <h2 class="cad-editor-inspection-title">Extrude</h2>
      <p>${choices.length ? "Choose the area inside a closed sketch." : "No closed sketch selected. Make a sketch first."}</p>
      ${choices.map(
        (choice) => html`
        <button class="chip cad-editor-extrude-profile" type="button" @focus=${() => pointTo(choice)}
          @pointerenter=${() => pointTo(choice)} @click=${() => choose(choice)}>
          ${choice.step.name}${choice.shape ? ` · ${tools[choice.shape.shape]}` : ""}
        </button>`,
      )}
      ${unusableProfile(shown, edit)}
      <p class="cad-editor-inspection-note">Enter selects the focused profile · Esc cancels</p>
    </section>`;
}

function unusableProfile(shown: Choice | undefined, edit: (step: Step) => void) {
  if (!shown || shown.shape) return nothing;
  const { step, issue } = shown;
  const reason = issue ? outlineIssues[issue] : "This sketch does not have a usable closed outline.";
  return html`<p class="cad-editor-inspection-error" role="alert">${step.enabled ? reason : "This sketch is disabled."}</p>
    ${step.enabled ? html`<button type="button" data-action="secondary" @click=${() => edit(step)}>Edit sketch</button>` : nothing}`;
}

interface Choices {
  readonly show: (mode: Mode) => void;
  readonly pick: (choice: Choice) => void;
  readonly target: (target: CutTarget) => void;
  readonly back: (draft: Depth) => void;
  readonly edit: (step: Step) => void;
}

function targetCard(mode: PickTarget, { show, target, back }: Choices) {
  return bodyChoice(
    mode,
    (pointed) => show({ ...mode, pointed }),
    target,
    () => back(mode.draft),
  );
}
export function pickCard(mode: Exclude<Mode, Depth>, options: Choices) {
  const { show, pick, edit } = options;
  return mode.phase === "target"
    ? targetCard(mode, options)
    : profileChoice(mode, (shown) => show({ ...mode, shown }), pick, edit);
}

interface DepthOptions {
  readonly issue?: string | undefined;
  readonly move: (depth: string, side: Side) => void;
  readonly submit: () => void;
  readonly leave: (event: FocusEvent) => void;
  readonly cancel: () => void;
  readonly fromSizes: boolean;
  readonly result: (cut: boolean) => void;
  readonly chooseEnd: (end: Depth["end"]) => void;
  readonly chooseSides: (two: boolean) => void;
  readonly replaceFace: () => void;
  readonly calculated: number | undefined;
  readonly ready: boolean;
}

export function depthControls(draft: Depth, options: DepthOptions) {
  const { submit, fromSizes, ready } = options;
  const two = draft.opposite !== undefined;
  const issue = two && !hasExtent(draft) ? depthIssue(draft) : options.issue;
  const { step, end } = draft;
  const fixedEdit = !!step && end === undefined;
  return html`
    <form class="cad-editor-extrude-card" ?data-fixed-edit=${fixedEdit} aria-label="Extrude" @submit=${(
      event: SubmitEvent,
    ) => {
      event.preventDefault();
      submit();
    }}>
      <h2 class="cad-editor-inspection-title">${step ? `${fromSizes ? "Review" : "Edit"} ${step.name}` : "Extrude"}</h2>
      ${depthInputs(draft, options, fixedEdit, !!issue)}
      ${issue ? depthWarning(draft, issue) : nothing}
      ${extentHint(draft, options, ready)}
    </form>`;
}

function depthInputs(draft: Depth, options: DepthOptions, fixedEdit: boolean, warn: boolean) {
  const { step, target, end, opposite } = draft;
  const { result, chooseEnd, chooseSides, ready, submit } = options;
  const pending = !!draft.committing;
  return html`
    ${fixedEdit ? html`<p>${target ? "Cut" : "New body"} · Fixed distance</p>` : nothing}
    ${resultControl(target, !!step, pending, result)}
    ${opposite === undefined ? endControl(end, canChooseEnd(draft), pending, ready, chooseEnd, submit) : nothing}
    ${sideChoice(draft, chooseSides)}
    <div class="cad-editor-extrude-fields" ?data-stacked=${fixedEdit || opposite !== undefined}>
      ${end ? nothing : depthField(draft, "text", warn, options)}
      ${opposite === undefined ? nothing : depthField(draft, "opposite", warn, options)}
      ${targetControl(target, !!step, pending, () => result(true))}
    </div>`;
}

function depthWarning(draft: Depth, issue: string) {
  const saved = draft.step?.input["distance"];
  return html`<p class="cad-editor-inspection-error" id="cad-depth-error" role="alert">${issue}
    ${typeof saved === "string" && depthOf(draft) === undefined ? `The saved depth stays ${saved}.` : nothing}</p>`;
}

function extentHint(draft: Depth, options: DepthOptions, ready: boolean) {
  if (draft.end === "through") return throughHint(!!draft.step, ready);
  if (draft.opposite !== undefined)
    return twoSideHint(draft, options.cancel, options.fromSizes ? "Back to Sizes" : "Cancel");
  return draft.end === "face" ? faceControls(draft, options) : fixedDepthHint(draft, options);
}

function throughHint(editing: boolean, ready: boolean) {
  return html`<p class="cad-editor-inspection-note">Red shows what is removed. There is no depth to drag. Choose Cut or press Enter to
    ${editing ? "update" : "add"} the step. Esc cancels.</p>
    <button class="cad-editor-through-submit" type="submit" data-action="primary" aria-label="Cut through all"
      ?disabled=${!ready}>Cut</button>`;
}

function fixedDepthHint(draft: Depth, { cancel, fromSizes }: DepthOptions) {
  const depth = depthOf(draft);
  const instruction = !draft.step
    ? "Release the arrow or press Enter to add the step."
    : usesBothDistances(draft)
      ? "Press Enter to update."
      : "Enter or leave the field to update.";
  return html`<p class="cad-editor-inspection-note" id="cad-depth-hint">
      ${depth === undefined ? "Enter a value, size name or formula." : `= ${sizeIn(depth, draft.base.design.units)} ·`}
      ${instruction}
    </p>
    ${
      draft.step
        ? html`<button type="button" data-action="secondary" ?disabled=${!!draft.committing}
          @pointerdown=${keepDepthFocus} @click=${cancel}>${fromSizes ? "Back to Sizes" : "Cancel"}</button>`
        : nothing
    }`;
}
