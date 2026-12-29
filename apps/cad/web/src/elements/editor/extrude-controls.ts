import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing, svg } from "lit";
import type { Step, Units } from "../../design/design";
import { MAX_FORMULA_LENGTH } from "../../design/formula/tokens";
import type { ProfileIssue } from "../../engine/profile";
import { resultControl, targetControl } from "./cut-controls";
import { type CutTarget, type Depth, depthOf, reverseCut } from "./extrude-draft";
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

export function profileChoice(
  choices: readonly Choice[],
  shown: Choice | undefined,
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
        face: !!shape.frame,
        shape,
        corner: undefined,
        pending: false,
        sizeOnRelease: false,
        click: (point) => {
          if (inside(shape, point)) choose(shown);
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
  readonly depth: string;
  readonly units: Units;
  readonly editing?: string | undefined;
  readonly target?: CutTarget | undefined;
  readonly issue?: string | undefined;
  readonly pending: boolean;
  readonly move: (depth: string) => void;
  readonly submit: () => void;
  readonly result: (cut: boolean) => void;
}

export function depthPreview(view: ViewportView | undefined, draft: Depth, handle: ExtrudeHandle, submit: () => void) {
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

export function depthControls({ depth, units, editing, issue, pending, target, move, submit, result }: DepthOptions) {
  return html`
    <form class="cad-editor-extrude-card" aria-label="Extrude" @submit=${(event: SubmitEvent) => {
      event.preventDefault();
      submit();
    }}>
      <h2 class="cad-editor-inspection-title">${editing ?? "Extrude"}</h2>
      ${resultControl(target, !!editing, pending, result)}
      <div class="cad-editor-extrude-fields">
        <label class="cad-editor-inspection-field">Depth
          <input id="cad-extrude-depth" class="cad-editor-inspection-input" type="text" autocomplete="off"
            maxlength=${MAX_FORMULA_LENGTH} placeholder=${units} .value=${depth} ?disabled=${pending}
            aria-invalid=${Boolean(issue)} @input=${(event: Event) => {
              if (event.currentTarget instanceof HTMLInputElement) move(event.currentTarget.value);
            }}>
        </label>
        ${targetControl(target, !!editing, pending, () => result(true))}
      </div>
      ${issue ? html`<p class="cad-editor-inspection-error" role="alert">${issue}</p>` : nothing}
      <p class="cad-editor-inspection-note">${target ? "Red shows what is removed." : "Drag the arrow or type a depth."}
        Releasing or pressing Enter ${editing ? "updates" : "adds"} the step. Esc cancels.</p>
    </form>`;
}
