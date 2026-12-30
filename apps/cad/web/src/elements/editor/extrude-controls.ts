import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing, svg } from "lit";
import type { Step } from "../../design/design";
import { MAX_FORMULA_LENGTH } from "../../design/formula/tokens";
import type { ProfileIssue } from "../../engine/profile";
import { endControl, resultControl, targetControl } from "./cut-controls";
import { canChooseEnd, type Depth, depthOf, type PickProfile, reverseCut } from "./extrude-draft";
import { extrusionGuide, inside, type PreviewShape } from "./extrude-geometry";
import type { ExtrudeHandle } from "./extrude-handle";
import { outlineIssues } from "./line-workspace";
import { tools } from "./sketch-input";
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

export function extrudeTool(begin: () => void, cancel: (() => void) | undefined, disabled: boolean) {
  return cancel
    ? html`<button type="button" class="chip" aria-pressed="true" ?disabled=${disabled}
        @click=${cancel}>Cancel Extrude</button>`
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

interface DepthOptions {
  readonly issue?: string | undefined;
  readonly move: (depth: string) => void;
  readonly submit: () => void;
  readonly result: (cut: boolean) => void;
  readonly chooseEnd: (end: Depth["end"]) => void;
  readonly ready: boolean;
}

export function depthPreview(view: ViewportView | undefined, draft: Depth, handle: ExtrudeHandle, submit: () => void) {
  if (draft.end === "through") return nothing;
  const canvas = view?.querySelector("canvas");
  const sight = view?.sight;
  if (!canvas || !sight) return nothing;
  const depth = depthOf(draft) ?? 0;
  const cut = !!draft.target;
  const guide = extrusionGuide(draft.shape, depth, sight, reverseCut(draft));
  return html`
    ${
      cut
        ? nothing
        : svg`<svg class="cad-editor-extrude-guide" aria-hidden="true">
      <polygon class="cad-editor-extrude-outline" points=${guide.base} />
      ${guide.sides.map((points) => svg`<polyline class="cad-editor-extrude-outline" data-preview points=${points} />`)}
      <polygon class="cad-editor-extrude-outline" data-preview points=${guide.top} />
    </svg>`
    }
    ${handle.render(
      guide.handle,
      depth,
      canvas.clientWidth,
      canvas.clientHeight,
      !!draft.committing,
      submit,
      cut ? "Drag to set depth; release to cut" : undefined,
    )}
  `;
}

export function depthControls(draft: Depth, { issue, move, submit, result, chooseEnd, ready }: DepthOptions) {
  const { step, target, end } = draft;
  const pending = !!draft.committing;
  return html`
    <form class="cad-editor-extrude-card" aria-label="Extrude" @submit=${(event: SubmitEvent) => {
      event.preventDefault();
      submit();
    }}>
      <h2 class="cad-editor-inspection-title">${step?.name ?? "Extrude"}</h2>
      ${resultControl(target, !!step, pending, result)}
      ${canChooseEnd(draft) ? endControl(end, pending, ready, chooseEnd, submit) : nothing}
      <div class="cad-editor-extrude-fields">
        ${end === "through" ? nothing : depthField(draft, !!issue, move)}
        ${targetControl(target, !!step, pending, () => result(true))}
      </div>
      ${issue ? html`<p class="cad-editor-inspection-error" role="alert">${issue}</p>` : nothing}
      ${
        end === "through"
          ? html`<p class="cad-editor-inspection-note">Red shows what is removed. There is no depth to drag. Choose Cut or press Enter to
            ${step ? "update" : "add"} the step. Esc cancels.</p>
          <button class="cad-editor-through-submit" type="submit" data-action="primary" aria-label="Cut through all"
            ?disabled=${!ready}>Cut</button>`
          : html`<p class="cad-editor-inspection-note">${target ? "Red shows what is removed." : "Drag the arrow or type a depth."}
          Releasing or pressing Enter ${step ? "updates" : "adds"} the step. Esc cancels.</p>`
      }
    </form>`;
}

function depthField({ text, base, committing }: Depth, invalid: boolean, move: DepthOptions["move"]) {
  return html`<label class="cad-editor-inspection-field">Depth
    <input id="cad-extrude-depth" class="cad-editor-inspection-input" type="text" autocomplete="off"
      maxlength=${MAX_FORMULA_LENGTH} placeholder=${base.design.units} .value=${text} ?disabled=${!!committing}
      aria-invalid=${invalid} @input=${(event: Event) => {
        if (event.currentTarget instanceof HTMLInputElement) move(event.currentTarget.value);
      }}>
  </label>`;
}
