import { afterEach, expect, spyOn, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { runtimeFor } from "../../../../shared/web/src/runtime";
import type { SettingsContext } from "../../../../shared/web/src/settings";
import type { Product } from "../../src/frame/frame";
import { openRelease } from "../../src/release/shell";
import { startRelease } from "../../src/release/start";
import { fakeApi } from "./fake-api";
import { inComposition } from "./release-document";
import { releaseFixture } from "./release-fixture";
import { groupLink } from "./workspace-links";

const path = "/api/session/permissions";
const permissions = `GET ${path}`;
const user = { role: "user", profile: "ada", version: 0, printer_ids: null } as const;
const html = document.documentElement;
const prefix = "/api/hassio_ingress/fixture";
let close: (() => void) | undefined;

afterEach(() => {
  close?.();
  close = undefined;
  delete html.dataset["filamentHost"];
  delete html.dataset["ingressPath"];
});

async function open(address: string, product: Product = "prism3d") {
  window.history.replaceState(null, "", (html.dataset["ingressPath"] ?? "") + address);
  const root = document.createElement("div");
  document.body.append(root);
  close = await openRelease(root, product);
}

function ingress() {
  html.dataset["filamentHost"] = "home-assistant";
  html.dataset["ingressPath"] = prefix;
}

async function placed(tag: string) {
  return waitFor(() => {
    const page = document.querySelector<HTMLElement>(`main > ${tag}`);
    if (!page) throw new Error(`${tag} is not placed`);
    return page;
  });
}

/** A placed page can have its own alerts. */
async function accessRetry() {
  return within(await screen.findByText(/Could not verify workshop access/)).getByRole("button", { name: "Retry" });
}

test.each([
  ["/filament/spools/K7Q2M", "filament-inventory", "My spools"],
  ["/filament/s/K7Q2M", "filament-inventory", "My spools"],
  ["/filament/no-such-page", "filament-inventory", "My spools"],
  ["/filament/import", "filament-inventory", "My spools"],
  ["/filament/invoice", "filament-inventory", "My spools"],
  ["/filament/receive", "filament-inventory", "My spools"],
  ["/filament/catalog", "filament-inventory", "Catalog"],
  ["/filament/places", "filament-inventory", "Places"],
  ["/workspace", "projects-page", "Library"],
  ["/workspace/discover", "projects-page", "Discover"],
  ["/workspace/slicer", "slicer-page", "Slicer"],
  ["/workspace/library/import", "projects-page", "Library"],
  ["/printers/queue", "production-page", "Print queue"],
  ["/printers/queue/uploads", "production-uploads", "Print queue"],
  ["/printers/queue/uploads/d4464fe5-f670-41c5-a3a0-becd71e938ff", "production-uploads", "Print queue"],
  ["/printers/maintenance", "printers-maintenance", "Maintenance"],
  ["/printers/parts", "printers-parts", "Parts & supplies"],
  ["/help/filament/places", "help-page", "Help"],
])("one release document opens %s", async (address, tag, label) => {
  fakeApi({ [permissions]: { body: user } });
  await open(address);
  await placed(tag);
  const nav = screen.getByRole("complementary");
  await waitFor(() =>
    expect(within(nav).getByRole("link", { current: "page" }).getAttribute("aria-label")).toBe(label),
  );
  expect(document.getElementsByTagName("main")).toHaveLength(1);
});

test.each([
  [
    "filament",
    ["filament", "help", "settings"],
    { standaloneFilament: true, climate: true, invoiceAi: true, notifications: true, stores: true },
  ],
  [
    "projects",
    ["projects", "help", "settings"],
    {
      standaloneFilament: false,
      climate: false,
      aiProviders: false,
      invoiceAi: false,
      notifications: false,
      stores: false,
    },
  ],
  [
    "projects",
    ["projects", "cad", "help", "settings"],
    {
      standaloneFilament: false,
      climate: false,
      aiProviders: true,
      invoiceAi: false,
      notifications: false,
      stores: false,
    },
  ],
  [
    "prism3d",
    undefined,
    { standaloneFilament: false, climate: true, invoiceAi: true, notifications: true, stores: true },
  ],
  ["prism3d", ["printers", "help", "settings"], { stores: true }],
] as const)("%s gives Settings its own release facts", async (product, installed, facts) => {
  fakeApi({ [permissions]: { body: user } });
  await inComposition(releaseFixture(installed), async () => {
    await open("/settings", product);
    const page = (await placed("settings-page")) as HTMLElement & { settingsContext: SettingsContext };
    expect(page.settingsContext).toMatchObject({ ...facts, ingressPath: "" });
    expect(page.settingsContext.session?.access).toEqual(user);
  });
});

test.each([user, { role: "admin", profile: "ada", version: 0 } as const])(
  "Filament ingress does not offer the local Stores directory to $role",
  async (access) => {
    ingress();
    fakeApi({ [`GET ${prefix}${path}`]: { body: access } });
    await inComposition(releaseFixture(["filament", "help", "settings"]), async () => {
      await open("/settings?view=stores&action=add", "filament");
      const page = (await placed("settings-page")) as HTMLElement & { settingsContext: SettingsContext };
      expect(page.settingsContext.stores).toBe(false);
      expect(page.settingsContext.ingressPath).toBe(prefix);
      expect(page.settingsContext.session?.access).toEqual(access);
      await within(page).findByRole("region", { name: "Release updates" });
      expect(within(page).queryByRole("region", { name: "Stores" })).toBeNull();
      expect(within(page).queryByRole("region", { name: "Add store" })).toBeNull();
    });
  },
);

test.each([
  ["prism3d", "CAD", "cad-page", "/workspace/cad", "CAD · Prism3D", undefined],
  [
    "projects",
    "CAD",
    "cad-page",
    "/workspace/cad",
    "CAD · Workspace by Prism3D",
    ["projects", "cad", "help", "settings"],
  ],
  [
    "projects",
    "Slicer",
    "slicer-page",
    "/workspace/slicer",
    "Slicer · Workspace by Prism3D",
    ["projects", "slicer", "help", "settings"],
  ],
] as const)(
  "%s marks the installed %s editor destination current",
  async (product, label, tag, path, title, installed) => {
    fakeApi({ [permissions]: { body: user } });
    await inComposition(releaseFixture(installed), async () => {
      await open(path, product);
      await placed(tag);
      expect(document.title).toBe(title);
      const nav = screen.getByRole("navigation", { name: "Main" });
      const link = within(nav).getByRole("link", { name: label, current: "page" });
      expect(link.getAttribute("href")).toBe(path);
    });
  },
);

test.each([
  ["Slicer", "CAD", ["projects", "cad", "help", "settings"]],
  ["CAD", "Slicer", ["projects", "slicer", "help", "settings"]],
] as const)(
  "without %s, standalone Projects still links to the installed %s editor",
  async (missing, label, installed) => {
    fakeApi({ [permissions]: { body: user } });
    await inComposition(releaseFixture(installed), async () => {
      await open("/workspace/library", "projects");
      expect((await groupLink("Workspace", label)).getAttribute("href")).toBe(`/workspace/${label.toLowerCase()}`);
      const nav = within(screen.getByRole("navigation", { name: "Main" }));
      expect(nav.queryAllByRole("link", { name: missing, hidden: true })).toEqual([]);
    });
  },
);

test("standalone Workspace names itself in the chrome and marks its page standalone", async () => {
  fakeApi({ [permissions]: { body: user } });
  await inComposition(releaseFixture(["projects", "help", "settings"]), async () => {
    await open("/workspace/library", "projects");
    expect((await placed("projects-page")).hasAttribute("standalone")).toBe(true);
    expect(document.title).toBe("Library · Workspace by Prism3D");
    expect(screen.getByText("Workspace by Prism3D")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "About Workspace" }));
    const about = await screen.findByRole("region", { name: "About Workspace" });
    expect(within(about).getByText("Workspace by Prism3D")).toBeTruthy();
  });
});

test("an address no installed app owns shows an error beside working navigation", async () => {
  fakeApi({ [permissions]: { body: user } });
  await inComposition(releaseFixture(["filament", "help", "settings"]), async () => {
    await open("/workspace/library", "filament");
    expect((await screen.findByRole("alert")).dataset["error"]).toBe("publication_unavailable");
    expect((await groupLink("Filament", "My spools")).getAttribute("aria-current")).toBeNull();
  });
});

test("a short local outage pauses the open Filament page and restores the same one on retry", async () => {
  const api = fakeApi({ [permissions]: { body: user } });
  await open("/filament/spools/K7Q2M");
  const page = (await placed("filament-inventory")) as HTMLElement & { active: boolean };
  expect(page.active).toBe(true);
  api.route(permissions, { status: 503 });
  fireEvent(window, new Event("focus"));
  const retry = await accessRetry();
  expect(page.isConnected).toBe(true);
  expect(page.active).toBe(false);
  expect(page.style.display).toBe("none");
  expect(screen.queryByRole("navigation", { name: "Main" })).toBeNull();
  api.route(permissions, { body: user });
  fireEvent.click(retry);
  await waitFor(() => expect(page.active).toBe(true));
  expect(page.style.display).toBe("");
  expect(document.querySelector("filament-inventory") === page).toBe(true);
  expect(screen.queryByText(/Could not verify/)).toBeNull();
});

test("history cannot display a private page or its navigation before a fresh access check", async () => {
  const api = fakeApi({ [permissions]: { body: user } });
  await open("/settings");
  const page = await placed("settings-page");
  const runtime = runtimeFor(document);
  const visit = runtime.sessionSignal;
  expect(visit?.aborted).toBe(false);
  const pending = Promise.withResolvers<{ status: number }>();
  api.route(permissions, () => pending.promise);
  fireEvent(window, Object.assign(new Event("pagehide"), { persisted: true }));
  expect(page.isConnected).toBe(false);
  expect(visit?.aborted).toBe(true);
  const before = api.sent("GET", path).length;
  fireEvent(window, new Event("focus"));
  expect(api.sent("GET", path)).toHaveLength(before);
  fireEvent(window, Object.assign(new Event("pageshow"), { persisted: true }));
  expect(api.sent("GET", path)).toHaveLength(before + 1);
  await screen.findByText("Checking workshop access…");
  expect(screen.queryByRole("navigation", { name: "Main" })).toBeNull();
  expect(document.querySelector("settings-page")).toBeNull();
  pending.resolve({ status: 503 });
  const retry = await accessRetry();
  expect(runtime.session).toBeNull();
  expect(api.navigations()).toEqual([]);
  api.route(permissions, { body: user });
  fireEvent.click(retry);
  expect((await placed("settings-page")) === page).toBe(false);
  expect(runtime.session?.access).toEqual(user);
});

test("a short local outage returns to the same Library screen and destination", async () => {
  const api = fakeApi({
    [permissions]: { body: user },
    "GET /api/projects/library": { body: { projects: [], storage_configured: true } },
  });
  await open("/workspace/library");
  const page = await placed("projects-page");
  const library = await waitFor(() => {
    const node = page.querySelector("projects-library");
    if (!node) throw new Error("Library is not placed");
    return node;
  });
  api.route(permissions, { status: 503 });
  fireEvent(window, new Event("focus"));
  const retry = await accessRetry();
  expect(library.isConnected).toBe(false);
  api.route(permissions, { body: user });
  fireEvent.click(retry);
  await waitFor(() => expect(library.isConnected).toBe(true));
  expect(screen.getByRole("link", { name: "Library", current: "page" })).toBeTruthy();
});

test("lost ingress access removes the page, and a verified retry starts a new visit", async () => {
  ingress();
  const admission = `GET ${prefix}${path}`;
  const api = fakeApi({ [admission]: { body: user } });
  await open("/filament/spools", "filament");
  const prior = await placed("filament-inventory");
  api.route(admission, { status: 503 });
  fireEvent(window, new Event("focus"));
  await screen.findByRole("heading", { name: "Filament can't check your access right now" });
  expect(prior.isConnected).toBe(false);
  api.route(admission, { body: user });
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect((await placed("filament-inventory")) === prior).toBe(false);
  expect(api.navigations()).toEqual([]);
});

test("a page that finishes loading during an outage is discarded, and a retry places a fresh one", async () => {
  const api = fakeApi({ [permissions]: { body: user } });
  const runtime = runtimeFor(document);
  const loading = Promise.withResolvers<HTMLElement>();
  const late = document.createElement("div");
  {
    using _ = spyOn(runtime, "place").mockImplementation(() => loading.promise);
    await open("/help");
    await screen.findByText("Loading Help…");
  }
  api.route(permissions, { status: 503 });
  fireEvent(window, new Event("focus"));
  const retry = await accessRetry();
  loading.resolve(late);
  await loading.promise;
  api.route(permissions, { body: user });
  fireEvent.click(retry);
  await placed("help-page");
  expect(late.isConnected).toBe(false);
});

test("a page that cannot load says so in its own place and leaves navigation working", async () => {
  fakeApi({ [permissions]: { body: user } });
  using _ = spyOn(runtimeFor(document), "place").mockRejectedValue(new Error("missing module"));
  await open("/help");
  const alert = await screen.findByRole("alert");
  expect(alert.dataset["error"]).toBe("publication_unavailable");
  expect(screen.getByRole("link", { name: "Help" }).getAttribute("aria-current")).toBe("page");
  expect((await groupLink("Printers", "All printers")).getAttribute("href")).toBe("/");
});

test("a release document opens its shell at any address other than sign-in", async () => {
  window.history.replaceState(null, "", "/help");
  fakeApi({ [permissions]: { body: user } });
  const root = document.createElement("div");
  root.id = "root";
  document.body.append(root);
  close = await startRelease("prism3d");
  await placed("help-page");
});

test("a protected release document without a root reports it", async () => {
  await expect(startRelease("filament")).rejects.toThrow("Missing release root");
});
