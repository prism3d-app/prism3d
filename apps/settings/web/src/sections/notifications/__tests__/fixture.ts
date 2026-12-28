import { afterEach, expect } from "bun:test";
import { BrowserRuntime, type InstalledApp } from "@prism3d/shared/runtime";
import { screen, waitFor } from "@testing-library/dom";
import { fakeApi, resetFakeApi } from "../../../../../../../shared/web/__tests__/fake-api";
import type { SectionContext } from "../../../../../../../shared/web/src/settings";
import { click, enter } from "../../sign-in/__tests__/fixture";
import { SettingsNotifications } from "../section";

export { click, enter, submit } from "../../sign-in/__tests__/fixture";
export const endpoint = "/api/settings/notifications";
export const empty = { source_revision: null, destinations: [] };
export const phone = {
  name: "Phone",
  id: "one",
  provider: "ntfy",
  revision: "r1",
  enabled: false,
  needs_relink: false,
};
export const core = { ...phone, id: "two", provider: "home_assistant", name: "Kitchen", enabled: true };
export const prefix = "/api/hassio_ingress/fixture";
let active: BrowserRuntime | undefined;

afterEach(() => {
  document.body.replaceChildren();
  active?.setSession(null);
  resetFakeApi();
});

export function open(body: unknown = empty, options: Partial<SectionContext> = {}, apps: InstalledApp[] = []) {
  const ingressPath = options.ingressPath ?? "";
  const path = ingressPath + endpoint;
  const read = `GET ${path}`;
  const write = `PUT ${path}`;
  const api = fakeApi({ [read]: { body }, [write]: { status: 204 } });
  const runtime = new BrowserRuntime({ installed: [{ id: "host", apiBase: "/api/" }, ...apps], ingressPath });
  const settings: SectionContext = {
    session: { epoch: 2, access: { role: "admin", profile: "alex", version: 1 } },
    installed: [],
    standaloneFilament: true,
    notifications: true,
    climate: false,
    invoiceAi: false,
    ingressPath,
    visible: true,
    policy: "required",
    returnUrl: new URL(location.href),
    reportAvailable() {},
    reportPolicy() {},
    navigate() {},
    ...options,
  };
  active = runtime;
  runtime.setSession(settings.session);
  const element = new SettingsNotifications();
  element.settings = settings;
  element.runtime = runtime;
  document.body.append(element);
  const writes = () => api.sent("PUT", path).map(({ body }) => body);
  return { api, element, settings, runtime, read, write, writes, path };
}

export async function notice(code: string) {
  await waitFor(() => expect(screen.getByRole("alert").dataset["code"]).toBe(code));
}

export async function ntfy() {
  await click("Add destination");
  await click("ntfy");
  await screen.findByLabelText("Display name");
  enter("Display name", " Phone ");
  enter("Topic", "private-topic");
  return screen.getByLabelText<HTMLInputElement>("Access token (optional)");
}
