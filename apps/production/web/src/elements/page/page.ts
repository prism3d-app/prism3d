import { LitElement } from "lit";
import { comingSoon } from "../../../../../../shared/web/src/coming-soon";
import "./page.css";

export class ProductionPage extends LitElement {
  protected override createRenderRoot() {
    return this;
  }

  protected override render() {
    return comingSoon(
      "Printers",
      "Print queue",
      "Shared print jobs for the workshop will live here. There is nothing to do on this page yet.",
    );
  }
}

export { ProductionPage as element };
