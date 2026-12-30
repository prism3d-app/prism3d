import { html, nothing, svg } from "lit";

const eye = svg`<path d="M1.5 9c3-5.5 12-5.5 15 0-3 5.5-12 5.5-15 0Zm5 0c0-3.3 5-3.3 5 0s-5 3.3-5 0Z" />`;
const crossed = svg`<path d="m3 2.5 12 13" />`;

export function visibilityButton(name: string, isHidden: boolean, toggle: () => void) {
  const action = isHidden ? "Show" : "Hide";
  return html`<button type="button" class="cad-editor-eye" aria-label=${`${action} ${name}`} title=${action} @click=${toggle}>
    <svg class="cad-editor-glyph" viewBox="0 0 18 18" aria-hidden="true">${eye}${isHidden ? crossed : nothing}</svg>
  </button>`;
}
