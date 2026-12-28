import { html, svg } from "lit";
import type { Shown } from "../../open/worker-side";

type Row = readonly [name: string, detail: string];

const fold = svg`<path d="M6.75 13.5L11.25 9L6.75 4.5" />`;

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
                ([name, detail]) => html`
                  <li class="cad-editor-row">
                    <span class="cad-editor-row-name">${name}</span>
                    <span class="cad-editor-detail">${detail}</span>
                  </li>`,
              )}
            </ol>`
          : html`<p class="cad-editor-empty">${empty}</p>`
      }
    </details>`;
}

/** The sizes, steps and bodies of the design, each in a section that folds. */
export function panel({ state: { design }, view }: Shown) {
  const names = new Map(design.bodies.map(({ id, name }) => [id, name]));
  const bodies = (view?.bodies ?? []).map((id, at): Row => [names.get(id) ?? `Body ${at + 1}`, ""]);
  return html`
    <aside class="cad-editor-panel" aria-label="Steps">
      ${section(
        "Sizes",
        design.parameters.map(({ name, value }): Row => [name, value]),
        "No sizes yet",
      )}
      ${section(
        "Steps",
        design.steps.map(({ name }, at): Row => [name, String(at + 1).padStart(2, "0")]),
        "No steps yet",
      )}
      ${section("Bodies", bodies, "No bodies yet", false)}
    </aside>`;
}
