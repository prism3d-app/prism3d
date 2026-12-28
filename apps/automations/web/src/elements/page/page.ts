import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement } from "lit";
import "./rules";
import { warning } from "./views";
import "./page.css";

export class AutomationsPage extends LitElement {
  static override properties = { editor: { type: Boolean } };
  declare editor: boolean;
  runtime?: BrowserRuntime;

  protected override createRenderRoot() {
    return this;
  }

  protected override render() {
    return html`<h1>Automations</h1>
      ${this.editor ? html`<automations-rules .runtime=${this.runtime ?? runtimeFor(this.ownerDocument)}></automations-rules>` : warning("Unregistered")}`;
  }
}

export { AutomationsPage as element };
