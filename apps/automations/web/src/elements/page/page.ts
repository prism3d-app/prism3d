import { LitElement } from "lit";
import { comingSoon } from "../../../../../../shared/web/src/coming-soon";
import "./page.css";

export class AutomationsPage extends LitElement {
  protected override createRenderRoot() {
    return this;
  }

  protected override render() {
    return comingSoon(
      null,
      "Automations",
      "You'll be able to get a notification when something happens in the workshop, such as a print finishing or a dry box getting too humid.",
    );
  }
}

export { AutomationsPage as element };
