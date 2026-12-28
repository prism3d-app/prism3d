import { BrowserRuntime } from "@prism3d/shared/runtime";
import type { DeviceBindings } from "../src/devices/bindings";
import type { BindingFlow, Candidate, DeviceSettings, Link, Owner } from "../src/devices/contracts";
import type { SectionContext, SettingsSession } from "../src/settings";
import { simulatedDevices } from "./device-fixture";

export function buttons(find: (name: string) => Promise<HTMLElement>) {
  return async (...names: string[]) => {
    for (const name of names) (await find(name)).click();
  };
}

export function bindingTest(element: DeviceBindings, owner: Owner, initial?: Candidate) {
  const fixture = simulatedDevices();
  const runtime = new BrowserRuntime({ installed: [{ id: owner, apiBase: `/api/${owner}/` }] });
  const session: SettingsSession = { epoch: 1, access: { role: "admin", profile: "alex", version: 1 } };
  runtime.setSession(session);
  let changed: Link | undefined;
  function open(candidate?: Candidate, link?: Link, devices: DeviceSettings = fixture.devices) {
    const bindingFlow: BindingFlow = {
      candidate,
      link,
      open: (_, item) => open(candidate, item, devices),
      change: (_, item) => {
        changed = item;
      },
      done: () => open(),
      deny: () => {
        element.settings = undefined;
      },
    };
    const settings: SectionContext = {
      session,
      devices,
      bindingFlow,
      visible: true,
      installed: [],
      ingressPath: "",
      standaloneFilament: false,
      policy: "required",
      climate: false,
      invoiceAi: false,
      returnUrl: new URL(location.href),
      navigate() {},
      reportPolicy() {},
      reportAvailable() {},
    };
    element.settings = settings;
  }
  element.runtime = runtime;
  open(initial);
  document.body.append(element);
  return { ...fixture, runtime, element, open, changed: () => changed };
}
