import { expect, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { click, core, empty, enter, notice, ntfy, open, phone, prefix, submit } from "./fixture";

const workshop = { source_revision: "connection-A", destinations: [core] };

test.each(["", "notify.mobile_app_phone"])(
  "Home Assistant pins the observed source for service '%s'",
  async (service) => {
    const { writes } = open(workshop);
    await click("Add destination");
    await click("Home Assistant");
    await screen.findByLabelText("Display name");
    enter("Display name", "Mobile");
    enter("Notification service (optional)", service);
    await submit("Check and save");
    await screen.findByRole("button", { name: "Kitchen" });
    expect(writes()).toEqual([
      {
        action: "add",
        name: "Mobile",
        enabled: false,
        target: { provider: "home_assistant", source_revision: "connection-A", ...(service ? { service } : {}) },
      },
    ]);
  },
);

test("an arbitrary service call is refused before writing", async () => {
  const { writes } = open(workshop);
  await click("Add destination");
  await click("Home Assistant");
  await screen.findByLabelText("Display name");
  enter("Display name", "Mobile");
  enter("Notification service (optional)", "switch.turn_on");
  await submit("Check and save");
  await notice("service");
  expect(screen.getByLabelText("Notification service (optional)").getAttribute("aria-invalid")).toBe("true");
  expect(writes()).toEqual([]);
});

test("missing source points to General, never to a local token editor", async () => {
  const { api } = open(empty, { climate: true });
  api.route("GET /api/settings/home-assistant", { body: { url: null, token_saved: false } });
  await click("Add destination");
  await click("Home Assistant");
  expect((await screen.findByRole("link", { name: "Home Assistant" })).getAttribute("href")).toBe(
    "/settings#home-assistant",
  );
  expect(screen.queryByRole("textbox")).toBeNull();
  await click("Back");
  await click("ntfy");
  await screen.findByLabelText("Topic");
});

test("a changed source while the editor is hidden requires an explicit new selection", async () => {
  const { api, element, settings, read, writes } = open(workshop);
  await click("Add destination");
  await click("Home Assistant");
  const name = await screen.findByLabelText<HTMLInputElement>("Display name");
  enter("Display name", "Bridge");
  element.settings = { ...settings, visible: false };
  await element.updateComplete;
  api.route(read, {
    body: { source_revision: "connection-B", destinations: [{ ...core, enabled: false, needs_relink: true }] },
  });
  element.settings = settings;
  await notice("conflict");
  expect(name.isConnected).toBe(false);
  await click("Kitchen");
  await notice("relink");
  expect(screen.getByRole<HTMLButtonElement>("switch").disabled).toBe(true);
  await click("Back to destinations");
  await click("Add destination");
  await click("Home Assistant");
  expect((await screen.findByLabelText<HTMLInputElement>("Display name")).value).toBe("");
  expect(writes()).toEqual([]);
});

test("Supervisor distinguishes a Core outage from permission loss and keeps ntfy usable", async () => {
  const { api, path, read } = open(
    { ...workshop, destinations: [phone, core] },
    { ingressPath: prefix, climate: true },
  );
  const monitor = `GET ${prefix}/api/settings/home-assistant/status`;
  api.route(monitor, { body: { state: "disconnected" } });
  await notice("unavailable");
  expect(screen.getByRole("link", { name: "Home Assistant" }).getAttribute("href")).toBe(
    `${prefix}/settings#home-assistant`,
  );
  await click("Kitchen");
  await screen.findByRole("switch", { checked: true });
  await click("Back to destinations");
  await click("Phone");
  await screen.findByRole("switch", { checked: false });
  await click("Back to destinations");
  api.route(monitor, { body: { state: "connected" } });
  await click("Reload");
  await waitFor(() => expect(screen.queryAllByRole("alert").length).toBe(0));
  api.route(read, { status: 503, headers: { "X-Filament-Access": "denied" } });
  await click("Reload");
  await notice("denied");
  expect(screen.queryByRole("button", { name: "Kitchen" })).toBeNull();
  expect(api.sent("GET", path)[0]?.headers.get("X-Filament-If-Profile")).toBe("alex");
  expect(api.sent("GET", `${prefix}/api/settings/home-assistant`)).toEqual([]);
});

test("an unavailable monitor does not block ntfy; a refused monitor clears private data", async () => {
  const { api } = open(workshop, { climate: true });
  api.route("GET /api/settings/home-assistant", { status: 503 });
  await notice("unavailable");
  await ntfy();
  await click("Cancel");
  await click("Cancel");
  api.route("GET /api/settings/home-assistant", { status: 403 });
  await click("Reload");
  await notice("denied");
  expect(screen.queryByRole("button", { name: "Kitchen" })).toBeNull();
});

test("links are limited to installed contributions with a real bookmark", async () => {
  const { element, settings } = open(workshop, { installed: [{ id: "automations", settingsSections: [] }] }, [
    {
      id: "printers",
      apiBase: "/api/printers/",
      help: {
        label: "Printers",
        index: "/index.json",
        ids: ["printers.alerts"],
        settingsHelp: { "printer-alerts": "printers.alerts" },
      },
    },
  ]);
  expect((await screen.findByRole("link", { name: "Automations" })).getAttribute("href")).toBe("/automations");
  expect(screen.queryByRole("link", { name: "Printer alerts" })).toBeNull();
  element.settings = { ...settings, installed: [{ id: "printers", settingsSections: ["printers-settings"] }] };
  expect((await screen.findByRole("link", { name: "Printer alerts" })).getAttribute("href")).toBe(
    "/settings#printer-alerts",
  );
  expect(screen.queryByRole("link", { name: "Automations" })).toBeNull();
  expect(screen.getByRole("link", { name: "Storage warnings" }).getAttribute("href")).toBe("/settings#storage");
});

test.each([
  { body: null },
  { body: { destinations: [] } },
  { body: { ...empty, destinations: [null] } },
  { body: { ...empty, destinations: [{ ...phone, enabled: "false" }] } },
  { body: { ...empty, destinations: [phone, phone] } },
  { status: 503 },
])("an unavailable or malformed list is not empty and can recover", async (failure) => {
  const { api, read } = open();
  api.route(read, failure);
  await notice("failed");
  expect(screen.queryByRole("button", { name: "Add destination" })).toBeNull();
  api.route(read, { body: workshop });
  await click("Try again");
  await screen.findByRole("button", { name: "Kitchen" });
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a failed refresh locks stale rows, and loss of access removes them", async () => {
  const { api, read } = open(workshop);
  await screen.findByRole("button", { name: "Kitchen" });
  api.route(read, { status: 503 });
  await click("Reload");
  await notice("failed");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Kitchen" }).disabled).toBe(true);
  api.route(read, { status: 401 });
  await click("Try again");
  await notice("denied");
  expect(screen.queryByRole("button")).toBeNull();
});

test("a pending first read never presents an empty configuration and is released on disconnect", async () => {
  const { api, read, element } = open();
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  const pending = Promise.withResolvers<{ body: typeof workshop }>();
  api.route(read, (_, init) => {
    started.resolve(init?.signal);
    return pending.promise;
  });
  const signal = await started.promise;
  expect((await screen.findByRole("status")).dataset["code"]).toBe("loading");
  expect(screen.queryByRole("button", { name: "Add destination" })).toBeNull();
  element.remove();
  expect(signal?.aborted).toBe(true);
  pending.resolve({ body: workshop });
  api.route(read, { body: empty });
  document.body.append(element);
  await screen.findByRole("button", { name: "Add destination" });
  expect(screen.queryByRole("button", { name: "Kitchen" })).toBeNull();
});

test("a denied save clears the secret, form and cached summary", async () => {
  const { api, write } = open(workshop);
  api.route(write, { status: 403 });
  const token = await ntfy();
  enter("Access token (optional)", "hidden");
  await submit("Check and save");
  await notice("denied");
  expect(token.value).toBe("");
  expect(token.isConnected).toBe(false);
  expect(screen.queryByRole("button")).toBeNull();
});

test("late writes cannot restore a revoked session or leak a draft", async () => {
  const { api, element, runtime, write } = open();
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  const pending = Promise.withResolvers<{ status: number }>();
  api.route(write, (_, init) => {
    started.resolve(init?.signal);
    return pending.promise;
  });
  await ntfy();
  await submit("Check and save");
  const signal = await started.promise;
  runtime.setSession(null);
  await element.updateComplete;
  expect(signal?.aborted).toBe(true);
  pending.resolve({ status: 204 });
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(screen.queryByRole("button")).toBeNull();
});

test("Escape cancels an editor and clears the password without saving", async () => {
  const { writes } = open();
  const token = await ntfy();
  enter("Access token (optional)", "sample");
  fireEvent.keyDown(token, { key: "Escape" });
  await screen.findByRole("button", { name: "ntfy" });
  expect(token.value).toBe("");
  expect(writes()).toEqual([]);
});
