import { LitElement } from "lit";
import { comingSoon } from "../../../../../../shared/web/src/coming-soon";
import "./maintenance.css";

class Maintenance extends LitElement {
  protected override createRenderRoot() {
    return this;
  }

  protected override render() {
    return comingSoon("Printers", "Maintenance", "You'll be able to log work on each printer and see what's due.");
  }
}

export { Maintenance as element };
