import { html, LitElement } from "lit";
import "./page.css";

export class AutomationsPage extends LitElement {
  protected override createRenderRoot() {
    return this;
  }

  protected override render() {
    return html`
      <h1 class="automations-page-title">Automations</h1>
      <section class="automations-page-placeholder">
        <h2 class="automations-page-card-title">Automations is coming soon.</h2>
        <p class="automations-page-copy">You'll be able to get a notification when something happens in the workshop, such as a print finishing or a dry box getting too humid.</p>
      </section>
    `;
  }
}

export { AutomationsPage as element };
