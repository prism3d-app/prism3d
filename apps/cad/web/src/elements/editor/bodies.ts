import { html, nothing, svg } from "lit";
import type { DrawStore } from "../../open/drawing";
import type { Shown } from "../../open/worker-side";
import "./bodies.css";

const cube = svg`<path d="M2.5 5.25 9 9m0 0 6.5-3.75M9 9v7.5M15.75 6A1.5 1.5 0 0 0 15 4.7l-5.25-3a1.5 1.5 0 0 0-1.5 0L3 4.7A1.5 1.5 0 0 0 2.25 6v6A1.5 1.5 0 0 0 3 13.3l5.25 3a1.5 1.5 0 0 0 1.5 0l5.25-3A1.5 1.5 0 0 0 15.75 12Z" />`;

const eye = svg`<path d="M1.5 9c3-5.5 12-5.5 15 0-3 5.5-12 5.5-15 0Zm5 0c0-3.3 5-3.3 5 0s-5 3.3-5 0Z" />`;

const crossed = svg`<path d="m3 2.5 12 13" />`;

/** The bodies of the model in view, by the names the design gives them. */
export function namedBodies({ state: { design }, view }: Shown) {
  const names = new Map(design.bodies.map(({ id, name }) => [id, name]));
  return (view?.bodies ?? []).map((id, at) => ({ id, name: names.get(id) ?? `Body ${at + 1}` }));
}

/** Which bodies are left out of the view, in a few words. */
export function hiddenNote(shown: Shown, drawing: DrawStore) {
  const [first, ...others] = namedBodies(shown).filter(({ id }) => drawing.isHidden(id));
  if (!first) return "";
  return others.length ? `${others.length + 1} bodies are hidden` : `${first.name} is hidden`;
}

/** The rows of the Bodies section. `changed` is called when one is shown or hidden. */
export function bodyRows(shown: Shown, drawing: DrawStore, changed: () => void) {
  const drawn = new Set<string>(drawing.bodies.map(({ id }) => id));
  return namedBodies(shown).map(({ id, name }) => {
    const isHidden = drawing.isHidden(id);
    const toggle = () => {
      drawing.setHidden(id, !isHidden);
      changed();
    };
    return html`
      <li class="cad-editor-row cad-editor-body" ?data-hidden=${isHidden}>
        <svg class="cad-editor-glyph" viewBox="0 0 18 18" aria-hidden="true">${cube}</svg>
        <span class="cad-editor-row-name cad-editor-body-name">${name}</span>
        ${isHidden ? html`<span class="cad-editor-detail cad-editor-hidden">Hidden</span>` : nothing}
        ${
          drawn.has(id)
            ? html`
              <button type="button" class="cad-editor-eye" aria-label=${`${isHidden ? "Show" : "Hide"} ${name}`}
                title=${isHidden ? "Show" : "Hide"} @click=${toggle}>
                <svg class="cad-editor-glyph" viewBox="0 0 18 18" aria-hidden="true">${eye}${isHidden ? crossed : nothing}</svg>
              </button>`
            : nothing
        }
      </li>`;
  });
}
