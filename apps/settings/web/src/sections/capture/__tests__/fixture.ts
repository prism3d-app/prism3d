import { expect } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { screen, waitFor } from "@testing-library/dom";
import { fakeApi, resetFakeApi } from "../../../../../../../shared/web/__tests__/fake-api";
import type { SectionContext } from "../../../../../../../shared/web/src/settings";
import { click } from "../../sign-in/__tests__/fixture";
import type { Capture } from "../api";
import { SettingsCapture } from "../section";

export { click, enter } from "../../sign-in/__tests__/fixture";

export const path = "/api/settings/capture";
export const post = `POST ${path}/preview`;
export const put = `PUT ${path}`;
export const get = `GET ${path}`;
export const preview = { revision: "v1", impacts: [], preserved: [] };
export const device = { source: "s", generation: "g", device: "d" };
export const series = { channel: "channel", capability: "power", device };
export const binding = { resource: { place: "dryer" }, revision: "a", from: "2026-01-01T00:00:00Z", until: null };
export const channel = {
  series,
  phase: "idle",
  bindings: [binding],
  effective: [{ phase: "print", purpose: "history", sampling: "off", origin: "device" }],
  rules: [{ rule: "one", binding, required: "every_change", eligibility: "sufficient", interrupted: false }],
} as const;
export const empty: Capture = {
  edit: { revision: "v1", workshop: [], profiles: [], assignments: [], devices: [], series: [], retention: [] },
  retention_options: { max_tiers: 4, max_graph_seconds: 31536000, max_pre_event_seconds: 3600, max_records: 800 },
  phases: ["idle", "print"],
  purposes: ["history", "archive", "detector", "pre_event"],
  presets: [
    { name: "diagnostics", schedule: [{ phase: "print", purpose: "history", sampling: "full" }] },
    { name: "monitoring_only", schedule: [{ phase: "idle", purpose: "archive", sampling: "off" }] },
  ],
  channels: [],
};
export const shared = {
  ...empty,
  edit: {
    ...empty.edit,
    profiles: [
      {
        id: "bench",
        name: "Bench",
        schedule: [{ phase: "idle", purpose: "archive", sampling: "off" }],
        limits: { readings: 42 },
      },
      { id: "other", name: "Other", schedule: [] },
    ],
    workshop: [{ phase: "idle", purpose: "archive", sampling: { interval_seconds: 20 } }],
    assignments: [{ device, profile: "bench" }],
    devices: [
      {
        device,
        schedule: [{ phase: "print", purpose: "history", sampling: "off" }],
      },
    ],
    series: [{ series, schedule: [] }],
    extensions: { archive: { enabled: false } },
  },
  channels: [channel],
};

let current: BrowserRuntime | undefined;

export function open(body: unknown = empty, fields: Partial<SectionContext> = {}) {
  const settings: SectionContext = {
    session: { epoch: 1, access: { role: "admin", profile: "admin", version: 1 } },
    installed: [],
    visible: true,
    ingressPath: "",
    capture: true,
    standaloneFilament: false,
    climate: false,
    invoiceAi: false,
    policy: "required",
    returnUrl: new URL(location.href),
    reportAvailable() {},
    reportPolicy() {},
    navigate() {},
    ...fields,
  };
  const url = settings.ingressPath + path;
  const api = fakeApi({
    [`GET ${url}`]: { body },
    [`POST ${url}/preview`]: { body: preview },
    [`PUT ${url}`]: { body: { revision: "v2" } },
  });
  const runtime = new BrowserRuntime({
    installed: [{ id: "host", apiBase: "/api/" }],
    ingressPath: settings.ingressPath,
  });
  runtime.setSession(settings.session);
  current = runtime;
  const element = new SettingsCapture();
  element.runtime = runtime;
  element.settings = settings;
  document.body.append(element);
  const previews = () => api.sent("POST", `${url}/preview`).map(({ body }) => body);
  const saves = () => api.sent("PUT", url).map(({ body }) => body);
  return { api, runtime, element, settings, previews, saves };
}

export function cleanup() {
  document.body.replaceChildren();
  current?.setSession(null);
  resetFakeApi();
}

export async function state(value: string) {
  await waitFor(() => expect(screen.getAllByRole("status").map((node) => node.dataset["state"])).toContain(value));
}

export async function alert(code: string) {
  await waitFor(() => expect(screen.getByRole("alert").dataset["code"]).toBe(code));
}

export async function select(...names: string[]) {
  for (const name of names) await click(name);
}
