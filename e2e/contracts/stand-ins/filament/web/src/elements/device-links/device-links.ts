import { DeviceBindings } from "../../../../../../../../shared/web/src/devices/bindings";
import type { Candidate, Destination } from "../../../../../../../../shared/web/src/devices/contracts";
import "./device-links.css";

export class element extends DeviceBindings {
  protected readonly owner = "filament";

  protected accepts(place: Destination, { target }: Candidate) {
    return (
      target.endpoint.capability === "humidity" || (target.endpoint.capability === "power" && place.kind === "dryer")
    );
  }
}
