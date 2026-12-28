import { LitElement } from "lit";
import { comingSoon } from "../../../../../../shared/web/src/coming-soon";
import "./parts.css";

class Parts extends LitElement {
  protected override createRenderRoot() {
    return this;
  }

  protected override render() {
    return comingSoon(
      "Printers",
      "Parts & supplies",
      "You'll be able to keep track of spare parts and what to reorder.",
    );
  }
}

export { Parts as element };
