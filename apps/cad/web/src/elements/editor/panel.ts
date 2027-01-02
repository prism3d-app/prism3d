import { html, nothing, svg, type TemplateResult } from "lit";
import type { Step } from "../../design/design";
import type { DrawStore } from "../../open/drawing";
import type { OpenDesign } from "../../open/open-design";
import type { SketchVisibility } from "../../open/sketch-visibility";
import { STEP_TYPES } from "../../step-types";
import type { BodyTree } from "./bodies";
import type { FaceRepair } from "./face-repair";
import type { StepHistoryPreview } from "./step-history";
import { visibilityButton } from "./visibility-button";
import "./panel.css";

interface Row {
  readonly number?: string;
  readonly name: string;
  readonly value?: string | undefined;
  readonly isFailed?: boolean;
  readonly isRepairing?: boolean;
  readonly current?: boolean;
  readonly edit?: (() => void) | undefined;
  readonly visibility?: TemplateResult | undefined;
  readonly actions?: TemplateResult | typeof nothing;
}

const fold = svg`<path d="M6.75 13.5L11.25 9L6.75 4.5" />`;

const warning = svg`<path d="M9 2.75L16.25 15.25H1.75ZM9 7.25V10.5M9 12.75V13" />`;

const failedMark = html`
  <span class="cad-editor-detail cad-editor-failed">
    <svg class="cad-editor-warning" viewBox="0 0 18 18" aria-hidden="true">${warning}</svg>
    Failed
  </span>`;

const row = ({ number, name, value, isFailed, isRepairing, current, edit, visibility, actions }: Row) => html`
  <li class="cad-editor-row" ?data-repairing=${isRepairing} aria-current=${current ? "step" : nothing}>
    ${number ? html`<span class="cad-editor-number">${number}</span>` : nothing}
    ${
      edit
        ? html`<button class="chip cad-editor-row-name" type="button" @click=${edit}>${name}</button>`
        : html`<span class="cad-editor-row-name">${name}</span>`
    }
    ${value ? html`<span class="cad-editor-detail">${value}</span>` : nothing}
    ${isFailed ? failedMark : nothing}
    ${visibility}
    ${actions}
  </li>`;

/** One with a count starts folded. */
function section(title: string, rows: readonly TemplateResult[], empty: string, isCounted = false) {
  return html`
    <details class="cad-editor-section" ?open=${!isCounted}>
      <summary class="cad-editor-summary">
        <svg class="cad-editor-fold" viewBox="0 0 18 18" aria-hidden="true">${fold}</svg>
        <h2 class="cad-editor-section-title">${title}</h2>
        ${isCounted ? html`<span class="cad-editor-count">${rows.length}</span>` : nothing}
      </summary>
      ${
        rows.length
          ? html`<ol class="cad-editor-rows">
              ${rows}
            </ol>`
          : html`<p class="cad-editor-empty">${empty}</p>`
      }
    </details>`;
}

interface PanelOptions {
  readonly repair: FaceRepair;
  readonly facePicking: DrawStore | undefined;
  readonly history: StepHistoryPreview;
  readonly modeling: boolean;
  readonly sizes: TemplateResult;
  readonly edit: (step: Step) => (() => void) | undefined;
  readonly actions: (step: Step) => TemplateResult | typeof nothing;
  readonly changed: () => void;
}

function sketchEye(sketches: SketchVisibility, { id, name }: Step, changed: () => void) {
  return visibilityButton(name, sketches.isHidden(id), () => {
    sketches.toggle(id);
    changed();
  });
}

function stepDetail(step: Step, { agentEdited }: OpenDesign["shown"]["state"]) {
  if (!step.enabled) return "Turned off";
  if (agentEdited?.includes(step.id)) return "Edited by Agent";
  return STEP_TYPES.find(step)?.fixedFirst ? "Fixed original" : undefined;
}

function historyDetail(step: Step, at: number, index: number | undefined, state: OpenDesign["shown"]["state"]) {
  return index !== undefined && at > index ? "Later" : stepDetail(step, state);
}

/** The sizes, steps and bodies of the design, each in a section that folds. */
export function panel(open: OpenDesign, tree: BodyTree, opts: PanelOptions) {
  const { repair, modeling, sizes, edit, changed, actions, history } = opts;
  const { shown, sketches } = open;
  const preview = history.drawing ?? opts.facePicking ?? repair.drawing;
  const { index } = history;
  const bodies = tree.rows(
    shown,
    preview ?? open.drawing,
    preview?.bodies.map(({ id }) => id),
  );
  const repairing = repair.phase ? repair.offer?.step : undefined;
  const { design } = shown.state;
  const { unavailable, failures } = shown;
  // Nothing is known of a newer format but its last result, which is not the same as having no steps.
  const isKnown = unavailable?.length !== 0;
  return html`
    <aside class="cad-editor-panel" aria-label="Steps">
      ${
        isKnown
          ? [
              sizes,
              section(
                "Steps",
                design.steps.map((step, at) =>
                  row({
                    number: String(at + 1).padStart(2, "0"),
                    name: step.name,
                    value: historyDetail(step, at, index, shown.state),
                    current: at === index,
                    isFailed: failures.has(step.id),
                    isRepairing: step.id === repairing,
                    edit: modeling || !step.enabled ? undefined : edit(step),
                    actions: actions(step),
                    visibility:
                      !modeling && !repair.phase && sketches.has(step) ? sketchEye(sketches, step, changed) : undefined,
                  }),
                ),
                "No steps yet",
              ),
            ]
          : nothing
      }
      ${section("Bodies", bodies, "No bodies yet", true)}
    </aside>`;
}
