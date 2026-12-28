import { DeviceBindings } from "../../../../../../../../shared/web/src/devices/bindings";
import type { Candidate, Destination } from "../../../../../../../../shared/web/src/devices/contracts";
import "./device-links.css";

export class element extends DeviceBindings {
  protected readonly owner = "printers";

  protected accepts(destination: Destination, { target }: Candidate) {
    return destination.kind === "printer" && ["power", "energy", "switch"].includes(target.endpoint.capability);
  }
}
