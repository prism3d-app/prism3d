import { html, LitElement } from "lit";
import picture from "./case-and-lid.svg?url&no-inline";
import "./start.css";

/** Where to start when no design is open. */
export class CadStart extends LitElement {
  protected override createRenderRoot() {
    return this;
  }

  #blank = () => this.dispatchEvent(new CustomEvent("cad-blank", { bubbles: true }));

  protected override render() {
    return html`
      <header class="cad-start-bar"><h1 class="cad-start-app" tabindex="-1">CAD</h1></header>
      <section class="cad-start-card" aria-labelledby="cad-start-title">
        <div class="cad-start-picture"><img src=${picture} alt="" width="139" height="128" /></div>
        <h2 class="cad-start-title" id="cad-start-title">Start a design</h2>
        <button type="button" data-action="primary" @click=${this.#blank}>Blank design</button>
      </section>`;
  }
}

export { CadStart as element };
