import { html, nothing, svg } from "lit";
import type { Shown } from "../../open/worker-side";
import "./panel.css";

interface Row {
  readonly number?: string;
  readonly name: string;
  readonly value?: string;
  readonly isFailed?: boolean;
}

const fold = svg`<path d="M6.75 13.5L11.25 9L6.75 4.5" />`;

const warning = svg`<path d="M9 2.75L16.25 15.25H1.75ZM9 7.25V10.5M9 12.75V13" />`;

const failedMark = html`
  <span class="cad-editor-detail cad-editor-failed">
    <svg class="cad-editor-warning" viewBox="0 0 18 18" aria-hidden="true">${warning}</svg>
    Failed
  </span>`;

function section(title: string, rows: readonly Row[], empty: string, isOpen = true) {
  return html`
    <details class="cad-editor-section" ?open=${isOpen}>
      <summary class="cad-editor-summary">
        <svg class="cad-editor-fold" viewBox="0 0 18 18" aria-hidden="true">${fold}</svg>
        <h2 class="cad-editor-section-title">${title}</h2>
        ${isOpen ? "" : html`<span class="cad-editor-count">${rows.length}</span>`}
      </summary>
      ${
        rows.length
          ? html`<ol class="cad-editor-rows">
              ${rows.map(
                ({ number, name, value, isFailed }) => html`
                  <li class="cad-editor-row">
                    ${number ? html`<span class="cad-editor-number">${number}</span>` : nothing}
                    <span class="cad-editor-row-name">${name}</span>
                    ${value ? html`<span class="cad-editor-detail">${value}</span>` : nothing}
                    ${isFailed ? failedMark : nothing}
                  </li>`,
              )}
            </ol>`
          : html`<p class="cad-editor-empty">${empty}</p>`
      }
    </details>`;
}

/** The sizes, steps and bodies of the design, each in a section that folds. */
export function panel({ state: { design }, view, unavailable, failures }: Shown) {
  // Nothing is known of a newer format but its last result, which is not the same as having no steps.
  const isKnown = unavailable?.length !== 0;
  const names = new Map(design.bodies.map(({ id, name }) => [id, name]));
  const bodies = (view?.bodies ?? []).map((id, at) => ({ name: names.get(id) ?? `Body ${at + 1}` }));
  return html`
    <aside class="cad-editor-panel" aria-label="Steps">
      ${
        isKnown
          ? [
              section(
                "Sizes",
                design.parameters.map(({ name, value }) => ({ name, value })),
                "No sizes yet",
              ),
              section(
                "Steps",
                design.steps.map(({ id, name }, at) => ({
                  number: String(at + 1).padStart(2, "0"),
                  name,
                  isFailed: failures.has(id),
                })),
                "No steps yet",
              ),
            ]
          : nothing
      }
      ${section("Bodies", bodies, "No bodies yet", false)}
    </aside>`;
}
