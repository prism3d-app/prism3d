import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing, type TemplateResult } from "lit";
import { MAX_FORMULA_LENGTH } from "../../design/formula/tokens";
import type { Choice } from "./extrude-controls";
import { inside, type PreviewShape } from "./extrude-geometry";
import { outlineIssues } from "./line-workspace";
import { areaWith, distanceTo } from "./projection-pick";
import {
  type AngleDraft,
  type AngleIssue,
  type AxisPick,
  type ProfilePick,
  type RevolveMode,
  sketchAxes,
} from "./revolve-draft";
import { type Corner, tools } from "./sketch-input";
import { sheetArea, sketchSheet } from "./sketch-sheet";
import "./revolve.css";

export function status(mode: RevolveMode | undefined) {
  const text =
    mode?.phase === "profile"
      ? "Revolve · Choose profile"
      : mode?.phase === "axis"
        ? "Revolve · Choose axis"
        : mode?.step
          ? `${mode.step.name} · Editing angle`
          : "Revolve preview · Not added yet";
  return html`<p class="cad-editor-selection">${text}</p>`;
}

interface Actions {
  readonly point: (choice: Choice) => void;
  readonly profile: (choice: Choice) => void;
  readonly useModel: (value: boolean) => void;
  readonly axis: (choice: AxisPick) => void;
  readonly angle: (mode: AngleDraft, view: ViewportView | undefined) => TemplateResult;
}

export function panel(mode: RevolveMode | undefined, view: ViewportView | undefined, actions: Actions) {
  if (!mode) return nothing;
  if (mode.phase === "profile") return profiles(mode.choices, mode.shown, actions.point, actions.profile);
  if (mode.phase === "axis") {
    const hasModel = mode.open.drawing.selection.models.some(({ isHidden, parts }) => !isHidden && !!parts);
    return axes(mode.profile, mode.model, hasModel, actions.useModel, actions.axis, mode.issue);
  }
  return actions.angle(mode, view);
}

export function tool(start: () => void, cancel: (() => void) | undefined, disabled: boolean) {
  return cancel
    ? html`<button type="button" class="chip" aria-pressed="true" ?disabled=${disabled}
        @click=${cancel}>Cancel Revolve</button>`
    : html`<button type="button" class="chip cad-editor-revolve-start" ?disabled=${disabled}
        @click=${start}>Revolve</button>`;
}

function sheet(
  shape: PreviewShape,
  click: (point: Corner, scale: number) => void,
  axes: ReturnType<typeof sketchAxes> = [],
) {
  return html`<div class="cad-editor-extrude-sheet">
    ${sketchSheet({
      area: areaWith(
        sheetArea(shape),
        axes.map(({ curve }) => curve),
      ),
      plane: shape.plane,
      shape,
      face: !!shape.face,
      moved: !!shape.frame,
      corner: undefined,
      sizeOnRelease: false,
      pending: false,
      click,
      move: () => undefined,
    })}
  </div>`;
}

function profileSheet(shown: Choice | undefined, choose: (choice: Choice) => void) {
  const shape = shown?.shape;
  return shown && shape
    ? sheet(shape, (at, scale) => {
        if (inside(shape, at, scale)) choose(shown);
      })
    : nothing;
}

function profileIssue(shown: Choice | undefined) {
  if (!shown || shown.shape) return nothing;
  const text = shown.issue ? outlineIssues[shown.issue] : "That sketch has no usable closed profile.";
  return html`<p class="cad-editor-inspection-error" role="alert">${text}</p>`;
}

function profiles(
  choices: readonly Choice[],
  shown: Choice | undefined,
  pointTo: (choice: Choice) => void,
  choose: (choice: Choice) => void,
) {
  return html`
    ${profileSheet(shown, choose)}
    <section class="cad-editor-extrude-card cad-editor-revolve-card" aria-label="Choose a Revolve profile">
      <h2 class="cad-editor-inspection-title">Revolve</h2>
      <p>${choices.length ? "Choose the area inside a closed sketch." : "Make a closed sketch first."}</p>
      ${choices.map(
        (choice) => html`
        <button type="button" class="chip cad-editor-revolve-choice" @focus=${() => pointTo(choice)}
          @pointerenter=${() => pointTo(choice)} @click=${() => choose(choice)}>
          ${choice.step.name}${choice.shape ? ` · ${tools[choice.shape.shape]}` : ""}
        </button>`,
      )}
      ${profileIssue(shown)}
      <p class="cad-editor-inspection-note">Enter chooses the focused profile. Esc cancels.</p>
    </section>`;
}

function pickLine(axes: ReturnType<typeof sketchAxes>, at: Corner, scale: number) {
  const ranked = axes.map((axis) => ({ axis, gap: distanceTo(axis.curve, at) })).sort((a, b) => a.gap - b.gap);
  const [first, second] = ranked;
  return first && first.gap < 10 / scale && (!second || second.gap - first.gap > 1 / scale) ? first.axis : undefined;
}

export function axes(
  chosen: ProfilePick,
  useModel: boolean,
  canUseModel: boolean,
  switchTo: (value: boolean) => void,
  choose: (axis: AxisPick) => void,
  issue?: string,
) {
  const choices = sketchAxes(chosen);
  return html`
    ${
      useModel
        ? nothing
        : sheet(
            chosen.shape,
            (at, scale) => {
              const axis = pickLine(choices, at, scale);
              if (axis) choose(axis);
            },
            choices,
          )
    }
    <section class="cad-editor-extrude-card cad-editor-revolve-card" aria-label="Choose a Revolve axis">
      <h2 class="cad-editor-inspection-title">Revolve</h2>
      <p>Choose a straight sketch line or model edge as the axis.</p>
      ${
        canUseModel
          ? html`<div class="cad-editor-revolve-axes" role="group" aria-label="Axis source">
        <button type="button" class="chip" aria-pressed=${!useModel} @click=${() => switchTo(false)}>Sketch lines</button>
        <button type="button" class="chip cad-editor-revolve-model" aria-pressed=${useModel} @click=${() => switchTo(true)}>Model edge</button>
      </div>`
          : nothing
      }
      ${
        useModel
          ? html`<p>Pick an edge on the model or expand a body and face in Steps to choose it with the keyboard.</p>`
          : choices.length
            ? html`<div class="cad-editor-revolve-axes">
              ${choices.map(
                (axis) => html`<button type="button" class="chip cad-editor-revolve-choice"
                @click=${() => choose(axis)}>${axis.label}</button>`,
              )}
            </div>`
            : html`<p>This sketch has no straight line. Add a construction line or choose a model edge.</p>`
      }
      ${issue ? html`<p class="cad-editor-inspection-error" role="alert">${issue}</p>` : nothing}
      <p class="cad-editor-inspection-note">Enter chooses the focused axis. Esc cancels.</p>
    </section>`;
}

const angleIssues: Record<AngleIssue, string> = {
  angle: "Enter an angle greater than 0° and up to 360°.",
  axis: "This profile cannot revolve around that axis. Check the axis and angle.",
  changed: "The design changed. Cancel and reopen Revolve.",
  "not-saved": "CAD couldn't finish Revolve. Your design is unchanged.",
};

export function angle(
  draft: AngleDraft,
  pending: boolean,
  issue: AngleIssue | undefined,
  change: (value: string) => void,
  submit: () => void,
  changeAxis: () => void,
  handle: TemplateResult | symbol,
) {
  return html`${handle}<form class="cad-editor-extrude-card cad-editor-revolve-card" aria-label="Revolve"
    @submit=${(event: SubmitEvent) => {
      event.preventDefault();
      submit();
    }}>
    <h2 class="cad-editor-inspection-title">${draft.step?.name ?? "Revolve"}</h2>
    <button type="button" class="chip" aria-label=${`Change axis: ${draft.axis.label}`}
      ?disabled=${pending} @click=${changeAxis}>Axis · ${draft.axis.label}</button>
    <label class="cad-editor-inspection-field">
      Angle
      <input id="cad-revolve-angle" class="cad-editor-inspection-input" type="text" autocomplete="off"
        aria-invalid=${!!issue} aria-describedby=${issue ? "cad-revolve-error" : nothing} ?disabled=${pending}
        maxlength=${MAX_FORMULA_LENGTH} .value=${draft.text}
        @input=${(event: Event) => {
          if (event.currentTarget instanceof HTMLInputElement) change(event.currentTarget.value);
        }}>
    </label>
    <button type="submit" hidden></button>
    <p>Result · New body</p>
    ${issue ? html`<p id="cad-revolve-error" class="cad-editor-inspection-error" role="alert" data-error=${issue}>${angleIssues[issue]}</p>` : nothing}
    <p class="cad-editor-inspection-note">Drag the arc or type an angle. Release or press Enter to
      ${draft.step ? "update the step" : "add one step"}. Esc cancels.</p>
  </form>`;
}
