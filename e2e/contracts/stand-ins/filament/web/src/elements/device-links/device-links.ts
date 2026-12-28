import { DeviceBindings } from "../../../../../../../../shared/web/src/devices/bindings";
import type { Candidate, Destination } from "../../../../../../../../shared/web/src/devices/contracts";
import "./device-links.css";

export class element extends DeviceBindings {
  protected readonly owner = "filament";

  protected accepts(place: Destination, { target }: Candidate) {
    if (place.kind === "printer") return false;
    const accepted =
      place.kind === "dryer" ? ["humidity", "temperature", "power", "energy"] : ["humidity", "temperature"];
    return accepted.includes(target.endpoint.capability);
  }
}
