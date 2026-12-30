import { afterEach, expect, test } from "bun:test";
import { BrowserRuntime, type Session } from "@prism3d/shared/runtime";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import type { SectionContext } from "../../../../../../../shared/web/src/settings";
import { element } from "../settings";

customElements.define("slicer-settings", element);

const profile = "6d0b8248-2505-4f66-8494-ce5f5bbf5ecc";
const other = "dc3f427d-cedc-4b17-8513-5efcc5a3fcf8";
const revision = "87c6eb40-7651-4e0a-8d36-9e071bf29021";
const nextRevision = "d10b60e9-96d0-4f04-bf48-3b1b3b1b97b9";
const id = "fixture-engine";
const engines = new Map([
  [
    id,
    {
      name: "Fixture engine",
      allowed: true,
      builds: [
        {
          printer: "Test printer",
          nozzleMicrons: 400,
          key: "fixture.1",
          slots: 1,
          approved: true,
          qualified: true,
          browserSupported: true,
        },
      ],
    },
  ],
]);

function session(profile: string): Session {
  return { epoch: 1, access: { profile, role: "user", version: 1, printer_ids: [] } };
}

function context(session: Session, visible = true): SectionContext {
  return {
    session,
    installed: [{ id: "slicer", settingsSections: ["slicer-settings"] }],
    visible,
    ingressPath: "/workshop",
    standaloneFilament: false,
    climate: false,
    aiProviders: false,
    invoiceAi: false,
    returnUrl: new URL("https://workshop.invalid/workshop/settings?category=slicer"),
    reportAvailable() {},
    navigate() {},
  };
}

function mount(runtime: BrowserRuntime, settings: SectionContext) {
  const view = new element();
  view.settings = settings;
  view.runtime = runtime;
  document.body.append(view);
  return view;
}

afterEach(() => document.body.replaceChildren());

test("the contributed switch persists the exact personal ID and reloads confirmed state", async () => {
  const requests: { path: string; method: string }[] = [];
  const user = session(profile);
  let value = { profile_scope: profile, revision, enabled: [] as string[] };
  const runtime = new BrowserRuntime({
    ingressPath: "/workshop",
    installed: [{ id: "slicer", apiBase: "/api/slicer/" }],
    browserEngines: () => engines,
    async fetch(path, init) {
      const method = init?.method ?? "GET";
      requests.push({ path: String(path), method });
      if (method === "PUT") {
        expect(JSON.parse(String(init?.body))).toEqual({ ...value, enabled: [id] });
        value = { ...value, revision: nextRevision, enabled: [id] };
      }
      return Response.json(value);
    },
  });
  runtime.setSession(user);
  const view = mount(runtime, context(user, false));
  await view.updateComplete;
  expect(requests).toEqual([]);
  view.settings = context(user);
  const read = () => screen.getByRole("switch", { name: "Fixture engine" });
  const toggle = await screen.findByRole("switch", { name: "Fixture engine" });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  toggle.focus();
  fireEvent.click(toggle);
  await waitFor(() => expect(read().getAttribute("aria-checked")).toBe("true"));
  expect(document.activeElement).toBe(read());
  view.remove();
  const reopened = mount(runtime, context(user));
  await waitFor(() => expect(read().getAttribute("aria-checked")).toBe("true"));
  expect(requests.every(({ path }) => path === "/workshop/api/slicer/browser-engines")).toBe(true);
  expect(requests.filter(({ method }) => method === "PUT")).toHaveLength(1);
  reopened.remove();
  runtime.setSession(null);
});

test("an outstanding write cannot set another profile's switch or show success in that visit", async () => {
  const user = session(profile);
  const successor = session(other);
  let active = user;
  const lastWrite = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const bodies: unknown[] = [];
  const runtime = new BrowserRuntime({
    installed: [{ id: "slicer", apiBase: "/api/slicer/" }],
    browserEngines: () => engines,
    async fetch(_, init) {
      if (init?.method === "PUT") {
        bodies.push(JSON.parse(String(init.body)));
        started.resolve();
        return lastWrite.promise;
      }
      return Response.json({ profile_scope: active.access.profile, revision, enabled: [] });
    },
  });
  runtime.setSession(user);
  const view = mount(runtime, context(user));
  fireEvent.click(await screen.findByRole("switch", { name: "Fixture engine" }));
  await started.promise;
  active = successor;
  runtime.setSession(successor);
  view.settings = context(successor);
  await view.updateComplete;
  lastWrite.resolve(Response.json({ profile_scope: profile, revision: nextRevision, enabled: [id] }));
  const toggle = await screen.findByRole("switch", { name: "Fixture engine" });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(screen.queryByText("Browser engine preference saved.")).toBeNull();
  expect(bodies).toEqual([{ profile_scope: profile, revision, enabled: [id] }]);
  runtime.setSession(null);
});

test("a click checks current policy and refreshes a newly restricted switch without writing", async () => {
  const user = session(profile);
  const writes: string[] = [];
  let current = engines;
  const runtime = new BrowserRuntime({
    installed: [{ id: "slicer", apiBase: "/api/slicer/" }],
    browserEngines: () => current,
    async fetch(path, init) {
      if (init?.method === "PUT") writes.push(String(path));
      return Response.json({ profile_scope: profile, revision, enabled: [] });
    },
  });
  runtime.setSession(user);
  mount(runtime, context(user));
  const before = await screen.findByRole("switch", { name: "Fixture engine", description: /Test printer/ });
  expect(before).toHaveProperty("disabled", false);
  current = new Map(Array.from(engines, ([key, distribution]) => [key, { ...distribution, allowed: false }]));
  fireEvent.click(before);
  const restricted = await screen.findByRole("switch", {
    name: "Fixture engine",
    description: /Restricted by host policy/,
  });
  expect(restricted).toBe(before);
  expect(restricted).toHaveProperty("disabled", true);
  expect(restricted.getAttribute("aria-disabled")).toBe("true");
  expect(writes).toEqual([]);
  runtime.setSession(null);
});
