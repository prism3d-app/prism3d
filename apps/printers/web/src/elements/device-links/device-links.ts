import { DeviceBindings } from "../../../../../../shared/web/src/devices/bindings";
import type { Candidate, Destination } from "../../../../../../shared/web/src/devices/contracts";
import "./device-links.css";

class PrinterLinks extends DeviceBindings {
  protected readonly owner = "printers";

  protected accepts(printer: Destination, { target }: Candidate) {
    const role = target.endpoint.capability;
    return printer.kind === "printer" && (role === "power" || role === "energy" || role === "switch");
  }
}

export { PrinterLinks as element };
