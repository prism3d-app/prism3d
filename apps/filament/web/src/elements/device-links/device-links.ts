import { DeviceBindings } from "../../../../../../shared/web/src/devices/bindings";
import type { Candidate, Destination } from "../../../../../../shared/web/src/devices/contracts";
import "./device-links.css";

class PlaceLinks extends DeviceBindings {
  protected readonly owner = "filament";

  protected accepts(place: Destination, { target }: Candidate) {
    if (place.kind === "printer") return false;
    const role = target.endpoint.capability;
    if (role === "humidity" || role === "temperature") return true;
    return place.kind === "dryer" && (role === "power" || role === "energy");
  }
}

export { PlaceLinks as element };
