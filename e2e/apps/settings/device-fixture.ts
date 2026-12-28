import { core, simulatedDevices } from "../../../shared/web/__tests__/device-fixture";
import type { DeviceSettings } from "../../../shared/web/src/devices/contracts";

/** This is a test document capability, not a package flag or a device API. */
export function deviceFixture(query: URLSearchParams): DeviceSettings {
  const { connections, devices, fault } = simulatedDevices(!query.has("empty"));
  if (query.has("changed")) fault.edit = "changed";
  if (query.has("denied")) fault.discovery = "denied";
  if (query.has("conflict")) fault.setup = "conflict";
  return {
    ...devices,
    async connections(context) {
      if (query.has("empty") && !connections.includes(core)) {
        const response = await context.request("settings/home-assistant");
        const settings: unknown = await response.json();
        if (settings && typeof settings === "object" && "token_saved" in settings && settings.token_saved === true) {
          connections.push(core);
        }
      }
      return devices.connections(context);
    },
  };
}
