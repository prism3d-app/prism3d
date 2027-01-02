import { afterEach, expect, spyOn, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { openRelease } from "../../src/release/shell";
import { releaseFetch } from "../../src/release/transport";
import { fakeApi } from "./fake-api";
import { inComposition } from "./release-document";
import { helpArticles, helpIndex, releaseFixture } from "./release-fixture";

const permissions = "GET /api/session/permissions";
const admin = { role: "admin", profile: "ada", version: 0 };
const user = { role: "user", profile: "grace", version: 1, printer_ids: null };
const fleet = { "GET /api/printers": { body: [] }, "GET /api/printer-models": { body: [] } };
const settings = {
  "GET /api/identity-providers": { body: [] },
  "GET /api/settings/home-assistant": { body: { url: null, token_saved: false } },
};
let close: (() => void) | undefined;

afterEach(() => {
  close?.();
  close = undefined;
  document.body.replaceChildren();
});

async function open(path = "/") {
  window.history.replaceState(null, "", path);
  const root = document.createElement("div");
  document.body.append(root);
  close = await openRelease(root, "prism3d");
}

async function accessRetry() {
  return within(await screen.findByRole("alert")).getByRole("button", { name: "Retry" });
}

test("Workshop opens the owner fleet with the correct navigation selected", async () => {
  const api = fakeApi({ ...fleet, [permissions]: { body: admin } });
  await open();
  await screen.findByRole("heading", { name: "No printers yet" });
  expect(document.getElementsByTagName("main")).toHaveLength(1);
  expect(api.sent("GET", "/api/printers")[0]?.headers.get("X-Filament-If-Profile")).toBe("ada");
  const nav = within(screen.getByRole("navigation", { name: "Main" }));
  expect(nav.getByRole("link", { name: "All printers" }).getAttribute("aria-current")).toBe("page");
  expect(screen.getByRole("link", { name: "Settings" }).getAttribute("aria-current")).toBeNull();
  const names = screen.getAllByRole("link").map((link) => link.getAttribute("aria-label"));
  expect(names.filter((name) => name === "Automations" || name === "Settings")).toEqual(["Automations", "Settings"]);
  expect(within(screen.getByRole("main")).queryByRole("link", { name: "Timelapses" })).toBeNull();
});

test("every sidebar group and destination has its own icon, not a stand-in shared by unrelated groups", async () => {
  fakeApi({ ...fleet, [permissions]: { body: admin } });
  await open();
  await screen.findByRole("heading", { name: "No printers yet" });
  const sidebar = screen.getByRole("complementary");
  const icon = (name: string) =>
    within(sidebar).getByRole("button", { name }).querySelector("svg path")?.getAttribute("d") ?? "";
  for (const name of ["Printers", "Filament", "Workspace"]) {
    const group = within(sidebar).getByRole("button", { name });
    if (group.getAttribute("aria-expanded") === "false") fireEvent.click(group);
    await waitFor(() => expect(group.getAttribute("aria-expanded")).toBe("true"));
  }
  const link = (name: string) =>
    within(sidebar).getByRole("link", { name }).querySelector("svg path")?.getAttribute("d");
  expect(link("All printers")).toBe(icon("Printers"));
  expect(link("My spools")).toBe(icon("Filament"));
  expect(new Set(["Printers", "Filament", "Workspace"].map(icon)).size).toBe(3);
  const destinations = within(sidebar)
    .getAllByRole("link")
    .filter((anchor) => anchor.hasAttribute("data-destination"));
  expect(destinations.length).toBeGreaterThan(10);
  expect(destinations.filter((anchor) => !anchor.querySelector("svg path")).map((anchor) => anchor.ariaLabel)).toEqual(
    [],
  );
});

test("a verified User sees Settings and Sign out without Admin controls", async () => {
  fakeApi({ ...fleet, [permissions]: { body: user } });
  await open();
  await screen.findByRole("button", { name: "Sign out" });
  expect(screen.getByRole("link", { name: "Settings" }).getAttribute("href")).toBe("/settings");
  for (const name of ["Printers", "Filament"]) expect(screen.getAllByRole("button", { name })).toHaveLength(1);
  for (const name of ["Sign in", "Timelapses", "Automations"]) expect(screen.queryByRole("link", { name })).toBeNull();
});

test("Automations opens for an Admin, and a User's direct link shows the fleet instead", async () => {
  const api = fakeApi({ ...fleet, [permissions]: { body: admin } });
  await open("/automations");
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("Unregistered");
  expect(api.sent("POST", "/api/automations/editor")).toEqual([]);
  expect(screen.getByRole("link", { name: "Automations" }).getAttribute("aria-current")).toBe("page");
  close?.();
  document.body.replaceChildren();
  api.route(permissions, { body: user });
  await open("/automations");
  await screen.findByRole("heading", { name: "No printers yet" });
  expect(screen.queryByRole("link", { name: "Automations" })).toBeNull();
});

test("a verified admin can open a single printer's calibration", async () => {
  fakeApi({
    [permissions]: { body: admin },
    "GET /api/printers/one/plate-check": {
      body: { name: "Atlas", revision: "a", area: null, references: [], trigger: null, pre_print_enabled: false },
    },
  });
  await open("/plate-check/one");
  await screen.findByRole("heading", { name: "Plate check" });
  await screen.findByRole("button", { name: "Take new photo" });
  expect(screen.getByRole("link", { name: "All printers" }).getAttribute("aria-current")).toBe("page");
});

test("an admin opens the timelapse gallery without reading the fleet", async () => {
  const api = fakeApi({
    [permissions]: { body: admin },
    "GET /api/printers/timelapses": { body: { printers: [], clips: [] } },
  });
  await open("/printers/timelapses");
  await screen.findByRole("heading", { name: "No timelapses yet" });
  expect(screen.getByRole("link", { name: "Capture settings" }).getAttribute("href")).toBe(
    "/printers/timelapses?view=settings",
  );
  expect(api.sent("GET", "/api/printers")).toEqual([]);
});

test("a User cannot open recordings or capture settings by direct link", async () => {
  fakeApi({ ...fleet, [permissions]: { body: user } });
  await open("/printers/timelapses?view=settings");
  await screen.findByRole("heading", { name: "Printers" });
  expect(screen.queryByRole("link", { name: "Timelapses" })).toBeNull();
  expect(screen.queryByRole("heading", { name: "Capture settings" })).toBeNull();
});

test.each([
  ["/help", admin],
  ["/help/filament/no-such-page#holders", user],
] as const)("Workshop opens %s without loading the fleet", async (path, access) => {
  const api = fakeApi({ [permissions]: { body: access }, [`GET ${helpIndex}`]: { body: helpArticles } });
  await open(path);
  const help =
    path === "/help"
      ? await screen.findByRole("region", { name: "Filament" })
      : await screen.findByRole("searchbox", { name: "Search for another page" });
  expect(help.closest("help-page")).not.toBeNull();
  expect(screen.getByRole("link", { name: "Help" }).getAttribute("aria-current")).toBe("page");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(api.sent("GET", "/api/printers")).toEqual([]);
});

test("a verified User opens the Parts & supplies owner without opening the fleet or queue API", async () => {
  const api = fakeApi({
    [permissions]: { body: user },
    "GET /api/printers/parts": { body: [] },
    "GET /api/printers/supplies": { body: { items: [], models: [], categories: [] } },
  });
  await open("/printers/parts");
  const main = within(screen.getByRole("main"));
  const heading = await main.findByRole("heading", { name: "Parts & supplies", level: 1 });
  expect(heading.closest("printers-parts")).not.toBeNull();
  expect(await main.findByRole("heading", { name: "No parts yet" })).not.toBeNull();
  expect(await main.findByRole("button", { name: "Needs attention · 0" })).not.toBeNull();
  expect(screen.getByRole("link", { name: "Parts & supplies" }).getAttribute("aria-current")).toBe("page");
  expect(api.sent("GET", "/api/production/queue")).toEqual([]);
  expect(api.sent("GET", "/api/printers")).toEqual([]);
});

test("a User opens an addressed printer's Maintenance history without mounting the fleet", async () => {
  const api = fakeApi({
    [permissions]: { body: user },
    "GET /api/printers/maintenance": {
      body: {
        printers: [
          {
            id: "atlas",
            name: "Atlas",
            model: "Bambu Lab H2D",
            location: null,
            recommendations: null,
            print_hours: {
              seconds: null,
              source: "unavailable",
              partial: true,
              resettable: false,
              reported_seconds: null,
              reported_at: null,
              baseline_seconds: null,
              baseline_at: null,
              baseline_by: null,
            },
          },
        ],
        entries: [],
        tasks: [],
        today: "2025-03-01",
      },
    },
  });
  await open("/printers/maintenance?printer=atlas");
  const main = within(screen.getByRole("main"));
  await main.findByRole("heading", { name: "Atlas", level: 1 });
  expect(main.getByRole("region", { name: "Tasks" })).toBeTruthy();
  const meter = within(main.getByRole("region", { name: "Print hours" }));
  expect(meter.queryByRole("button")).toBeNull();
  const history = within(main.getByRole("region", { name: "Printer history" }));
  expect(history.getByRole("status").getAttribute("data-result")).toBe("empty-log");
  expect(history.getByRole("button", { name: "Add entry" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Maintenance", current: "page" }).getAttribute("href")).toBe(
    "/printers/maintenance",
  );
  expect(api.sent("GET", "/api/printers")).toEqual([]);
});

test("Print queue links to private uploads without loading printers, scheduling or private data", async () => {
  const api = fakeApi({ [permissions]: { body: admin } });
  await open("/printers/queue");
  const main = within(screen.getByRole("main"));
  await main.findByRole("heading", { name: "Print queue", level: 1 });
  expect(main.getByRole("heading", { name: "Scheduling is not available yet" })).toBeTruthy();
  expect(main.getByRole("link", { name: "Open Print uploads" }).getAttribute("href")).toBe("/printers/queue/uploads");
  expect(main.queryByRole("button")).toBeNull();
  expect(api.sent("GET", "/api/projects/artifacts")).toEqual([]);
  expect(api.sent("GET", "/api/production/queue")).toEqual([]);
  expect(api.sent("GET", "/api/printers")).toEqual([]);
});

test.each([
  ["/", "printers"],
  ["/help", "help"],
  ["/printers/queue", "production"],
])("a missing publication at %s never falls back to the fleet", async (path, omitted) => {
  const api = fakeApi({ [permissions]: { body: admin } });
  const installed = ["printers", "projects", "production"].filter((owner) => owner !== omitted);
  await inComposition(releaseFixture(installed), async () => {
    await open(path);
    expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("publication_unavailable");
    expect(screen.queryByRole("status")).toBeNull();
    expect(api.sent("GET", "/api/printers")).toEqual([]);
  });
});

test.each([
  { installed: ["settings", "projects"], path: "/api/projects/storage/admin" },
  { installed: ["settings", "printers"], path: "/api/storage/admin" },
])("Storage uses $path with the verified profile, independent of Library settings", async ({ installed, path }) => {
  const api = fakeApi({
    ...settings,
    [permissions]: { body: admin },
    [`GET ${path}`]: { body: { roots: [], can_add_s3: false, locations: [], policies: [] } },
  });
  await inComposition(releaseFixture(installed), async () => {
    await open("/settings?category=storage");
    await screen.findByRole("button", { name: "Check all" });
    expect(screen.getByRole("link", { name: "Storage", current: "page" })).toBeTruthy();
    expect(api.sent("GET", path)[0]?.headers.get("X-Filament-If-Profile")).toBe("ada");
    expect(api.sent("GET", "/api/projects/storage/settings")).toEqual([]);
  });
});

test("a Devices bookmark cannot activate unregistered providers or replace existing Home Assistant setup", async () => {
  const api = fakeApi({ ...settings, [permissions]: { body: admin } });
  await open("/settings?category=devices");
  const categories = within(await screen.findByRole("navigation", { name: "Settings categories" }));
  expect(categories.getByRole("link", { current: "page" }).getAttribute("href")).toBe("/settings");
  expect(categories.queryByRole("link", { name: "Devices" })).toBeNull();
  await screen.findByLabelText("Access token");
  expect(api.sent("GET", "/api/settings/home-assistant/devices")).toEqual([]);
});

test("a Settings refusal returns to the category only if the Host confirms the session expired", async () => {
  const path = "/api/filament/api-clients";
  const api = fakeApi({ ...settings, [permissions]: { body: admin }, [`POST ${path}`]: { status: 401 } });
  await open("/settings?category=filament#invoice-reading");
  const link = await screen.findByRole("link", { name: "Settings" });
  await screen.findByRole("navigation", { name: "Settings categories" });
  expect(link.getAttribute("aria-current")).toBe("page");
  const reads = api.sent("GET", "/api/session/permissions").length;
  expect((await releaseFetch(path, { method: "POST" })).status).toBe(401);
  await waitFor(() => expect(api.sent("GET", "/api/session/permissions")).toHaveLength(reads + 1));
  expect(api.navigations()).toEqual([]);
  expect(api.sent("POST", path)[0]?.headers.get("X-Filament-If-Profile")).toBe("ada");

  api.route(permissions, { status: 401 });
  expect((await releaseFetch(path, { method: "POST" })).status).toBe(401);
  await waitFor(() => expect(api.navigations()).toEqual(["/login?next=%2Fsettings%3Fcategory%3Dfilament"]));
  expect(document.querySelector("settings-page")).toBeNull();
});

test.each([null, { role: "admin" }, { ...user, printer_ids: [1] }, { ...user, role: "unknown" }, { role: "guest" }])(
  "an unverified permissions answer never admits the Workshop: %p",
  async (body) => {
    const api = fakeApi({ [permissions]: { body } });
    await open();
    expect(within(await screen.findByRole("alert")).getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Main" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
    expect(document.querySelector("printers-workshop")).toBeNull();
    expect(api.sent("GET", "/api/printers")).toEqual([]);
  },
);

test.each([
  "/",
  "/help",
  "/filament/spools",
  "/settings",
  "/printers/queue",
  "/printers/maintenance",
  "/printers/timelapses",
  "/automations",
  "/workspace/cad",
  "/workspace/slicer",
])("a signed-out visitor never mounts a protected %s document", async (path) => {
  const api = fakeApi({ [permissions]: { status: 401 } });
  await open(path);
  await waitFor(() => expect(api.navigations()).toEqual([`/login?next=${encodeURIComponent(path)}`]));
  expect(screen.queryByRole("navigation")).toBeNull();
  expect(api.sent("GET", "/api/printers")).toEqual([]);
  expect(api.sent("GET", helpIndex)).toEqual([]);
  expect(
    document.querySelector(
      "help-page,filament-inventory,printers-workshop,settings-page,production-page,cad-page,slicer-page,automations-page,printers-maintenance,printers-timelapses",
    ),
  ).toBeNull();
});

test("a temporary verification outage hides Settings until access is confirmed again", async () => {
  const api = fakeApi({ ...settings, [permissions]: { body: admin } });
  await open("/settings");
  const input = await screen.findByRole("textbox", { name: "Home Assistant URL" });
  api.route(permissions, { status: 503 });
  fireEvent(window, new Event("focus"));
  const retry = await accessRetry();
  expect(screen.queryByRole("textbox", { name: "Home Assistant URL" }) === null).toBe(true);
  expect(input.isConnected).toBe(false);
  expect(screen.queryByRole("navigation", { name: "Main" })).toBeNull();
  api.route(permissions, { body: admin });
  fireEvent.click(retry);
  await screen.findByRole("textbox", { name: "Home Assistant URL" });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(api.navigations()).toEqual([]);
});

test("a temporary verification outage stops the fleet stream until the same visit is verified", async () => {
  const api = fakeApi({ ...fleet, [permissions]: { body: user } });
  const stream = api.stream("/api/printers/events");
  await open();
  const heading = await screen.findByRole("heading", { name: "Printers" });
  const visit = heading.closest("printers-workshop");
  expect(visit !== null).toBe(true);
  await waitFor(() => expect(stream.opened()).toBe(1));

  api.route(permissions, { status: 503 });
  fireEvent(window, new Event("focus"));
  const retry = await accessRetry();
  expect(heading.isConnected).toBe(false);
  expect(screen.queryByRole("heading", { name: "Printers" })).toBeNull();
  expect(stream.opened()).toBe(0);

  api.route(permissions, { body: user });
  fireEvent.click(retry);
  const restored = await screen.findByRole("heading", { name: "Printers" });
  expect(restored.closest("printers-workshop") === visit).toBe(true);
  await waitFor(() => expect(stream.opened()).toBe(1));
});

test("a changed grant reloads instead of reusing the earlier verified view", async () => {
  const api = fakeApi({ ...fleet, [permissions]: { body: user } });
  using reload = spyOn(location, "reload").mockImplementation(() => {});
  await open();
  await screen.findByRole("heading", { name: "Printers" });
  api.route(permissions, { body: { ...user, version: 2, printer_ids: [] } });
  fireEvent(window, new Event("pageshow"));
  await waitFor(() => expect(reload.mock.calls).toEqual([[]]));
  expect(document.querySelector("prism3d-frame")).toBeNull();
});
