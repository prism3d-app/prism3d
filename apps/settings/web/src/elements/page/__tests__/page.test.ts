import { afterEach, expect, setSystemTime, test } from "bun:test";
import { BrowserRuntime, type Session } from "@prism3d/shared/runtime";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { simulatedDevices } from "../../../../../../../shared/web/__tests__/device-fixture";
import type {
  InstalledSettingsOwner,
  SectionContext,
  SettingsContext,
  SettingsContribution,
} from "../../../../../../../shared/web/src/settings";
import { readSettingsAddress } from "../address";
import { observeColumns, pack } from "../columns";
import { element } from "../page";

const printers = {
  id: "printers",
  settingsSections: ["printers-settings", "printers-streaming-overlays", "printers-connected-account"],
};
const filament = { id: "filament", settingsSections: ["filament-settings"] };
const projects = { id: "projects", settingsSections: ["projects-settings", "projects-connected-account"] };
const slicer = { id: "slicer", settingsSections: ["slicer-settings"] };
const admin: Session = { epoch: 0, access: { role: "admin", profile: "ada", version: 0 } };
const user: Session = { epoch: 0, access: { role: "user", profile: "grace", version: 0, printer_ids: [] } };
const prefix = "/api/hassio_ingress/local-test";
const savedStore = { id: "00000000-0000-4000-8000-000000000001", name: "Layer Supply", homepage: null };
const placed: Array<{ owner: string; tag: string; element: DraftSection }> = [];
let failedTag: string | undefined;

class DraftSection extends HTMLElement implements SettingsContribution {
  settings: SectionContext | undefined;

  connectedCallback() {
    const label = this.ownerDocument.createElement("label");
    label.textContent = "Example owner draft";
    label.append(this.ownerDocument.createElement("input"));
    this.append(label);
  }
}

customElements.define("test-settings-section", DraftSection);
customElements.define("settings-page", element);
const runtime = new BrowserRuntime({
  installed: [
    { id: "host", apiBase: "/api/" },
    { id: "help", apiBase: "/api/help/" },
    {
      id: "printers",
      apiBase: "/api/printers/",
      help: {
        label: "Printers",
        index: "/printers/help/index.json",
        ids: ["printers.overlay-source", "printers.overlay-browser-source"],
        settingsHelp: {
          "overlay-source": "printers.overlay-source",
          "overlay-browser-source": "printers.overlay-browser-source",
        },
      },
    },
    ...[filament, projects, slicer].map(({ id }) => ({ id, apiBase: `/api/${id}/` })),
  ],
  fetch: async (path) => {
    if (path === "/api/settings/stores") return Response.json([savedStore]);
    if (path === "/api/session/pairing/review")
      return Response.json({
        review: "review-handle",
        code: "ABCD-2345",
        origin: window.location.origin,
        purpose: "session",
        expires_at: "2030-03-08T12:05:00Z",
        remaining_ms: 300_000,
        options: null,
      });
    if (path === "/api/settings/notifications") return Response.json({ source_revision: null, destinations: [] });
    if (path === "/api/settings/capture") {
      return Response.json({
        edit: { revision: "v1", workshop: [], profiles: [], assignments: [], devices: [], series: [], retention: [] },
        retention_options: { max_tiers: 4, max_graph_seconds: 31536000, max_pre_event_seconds: 3600, max_records: 800 },
        phases: ["idle"],
        purposes: ["history"],
        presets: [],
        channels: [],
      });
    }
    if (path === "/api/projects/storage/admin") {
      return Response.json({ roots: ["approved"], can_add_s3: false, locations: [], policies: [] });
    }
    if (path === "/api/settings/release-updates")
      return Response.json({ enabled: false, installed: null, result: null });
    return new Response(null, { status: 404 });
  },
  placeElement: async (owner, tag) => {
    if (tag === failedTag) throw new Error("Section module unavailable");
    const element = new DraftSection();
    placed.push({ owner, tag, element });
    return element;
  },
});

function open(path: string, installed: readonly InstalledSettingsOwner[], fields: Partial<SettingsContext> = {}) {
  window.history.replaceState(null, "", path);
  const page = new element();
  page.runtime = runtime;
  page.settingsContext = {
    session: admin,
    installed,
    standaloneFilament: false,
    ingressPath: "",
    climate: false,
    aiProviders: true,
    invoiceAi: true,
    ...fields,
  };
  runtime.setSession(page.settingsContext.session);
  document.body.append(page);
  return page;
}

function tabs() {
  return within(screen.getByRole("navigation", { name: "Settings categories" }));
}

function labels() {
  return tabs()
    .getAllByRole("link")
    .map((link) => link.textContent);
}

afterEach(() => {
  setSystemTime();
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  placed.length = 0;
  failedTag = undefined;
  runtime.setSession(null);
  localStorage.clear();
});

test("the current Settings visit places one Help panel and only explicit Learn more changes its page", async () => {
  open("/settings", [filament]);
  const updates = within(await screen.findByRole("region", { name: "Release updates" }));
  const control = updates.getByRole("button", { name: "Learn more" });
  fireEvent.click(control);
  await screen.findByRole("textbox", { name: "Example owner draft" });
  const placedPanel = placed.find(({ tag }) => tag === "help-panel");
  expect(placedPanel?.owner).toBe("help");
  const panel = placedPanel?.element;
  if (!panel) throw new Error("No panel");
  expect(panel.getAttribute("entry")).toBe("settings.release-updates");
  const signIn = within(screen.getByRole("region", { name: "Sign-in" }));
  const next = signIn.getByRole("button", { name: "Learn more" });
  next.focus();
  expect(panel.getAttribute("entry")).toBe("settings.release-updates");
  fireEvent.click(next);
  expect(panel.getAttribute("entry")).toBe("settings.sign-in");
  fireEvent.click(tabs().getByRole("link", { name: "Filament" }));
  await screen.findByRole("link", { name: "Filament", current: "page" });
  expect(panel.isConnected).toBe(true);
  expect(panel.getAttribute("entry")).toBe("settings.sign-in");
  panel.dispatchEvent(new CustomEvent("close-help", { bubbles: true }));
  await waitFor(() => expect(panel.isConnected).toBe(false));
});

test.each([
  { name: "People", card: "people", session: admin },
  { name: "Your sign-in", card: "people", session: user, path: "/settings?view=your-sign-in" },
  { name: "Home Assistant", card: "home-assistant", session: admin },
  { name: "AI providers", card: "ai-providers", session: user },
  { name: "Connected accounts", card: "connected-accounts", session: user },
  { name: "Release updates", card: "release-updates", session: admin },
])("$name opens its own help and receives focus on return from Help", async ({ name, card, session, path }) => {
  open(path ?? `/settings#${card}`, [printers, filament], { climate: true, session });
  const region = await screen.findByRole("region", { name });
  await waitFor(() => expect(document.activeElement === region).toBe(true));
  fireEvent.click(within(region).getByRole("button", { name: "Learn more" }));
  await waitFor(() => {
    const panel = placed.find(({ tag }) => tag === "help-panel");
    expect(panel?.element.getAttribute("entry")).toBe(`settings.${card}`);
  });
});

test("a failed panel placement leaves its card usable and a later placement can succeed", async () => {
  failedTag = "help-panel";
  open("/settings?view=your-sign-in", [], { session: user });
  const devices = within(await screen.findByRole("region", { name: "Your sign-in" }));
  const control = devices.getByRole("button", { name: "Learn more" });
  fireEvent.click(control);
  fireEvent.click(await screen.findByRole("button", { name: "Close help" }));
  expect(document.activeElement).toBe(control);
  failedTag = undefined;
  fireEvent.click(control);
  await screen.findByRole("textbox", { name: "Example owner draft" });
  expect(placed.map(({ tag }) => tag)).toEqual(["help-panel"]);
});

test.each(["your-sign-in", "signed-in-browsers", "link-google", "link-github", "approve-browser"])(
  "Home Assistant excludes local controls at %s",
  async (view) => {
    open(`${prefix}/settings?view=${view}`, [], { session: admin, ingressPath: prefix, standaloneFilament: true });
    await screen.findByRole("heading", { name: /^Settings$/ });
    expect(
      screen.queryByRole("region", {
        name: /Your sign-in|People|Signed-in browsers|Link Google|Link GitHub|Approve a browser/,
      }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /Add a device|Recovery code|Sign out/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /Your sign-in|Go to passkeys/ })).toBeNull();
  },
);

test("a scanned pairing bookmark strips its fragment and opens only the review", async () => {
  setSystemTime(new Date("2026-12-30T12:00:00Z"));
  open("/settings?view=approve-browser#pairing=ABCD-2345", [], { session: { ...user, remembered: true } });
  await screen.findByRole("heading", { name: "Check before you approve" });
  expect(location.search + location.hash).toBe("?view=approve-browser");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Approve with your passkey" }).disabled).toBe(true);
  expect(screen.queryByRole("heading", { name: "Approved" })).toBeNull();
});

test("history and hash events for the same scan leave the accepted review visible", async () => {
  setSystemTime(new Date("2026-12-30T12:00:00Z"));
  open("/settings?view=approve-browser", [], { session: { ...user, remembered: true } });
  await screen.findByRole("textbox", { name: "Matching code" });
  const oldURL = location.href;
  history.pushState(null, "", "#pairing=ABCD-2345");
  const newURL = location.href;
  window.dispatchEvent(new PopStateEvent("popstate"));
  window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL, newURL }));
  const details = await screen.findByLabelText("Browser approval details");
  expect(details.dataset["purpose"]).toBe("session");
  expect(location.hash).toBe("");
  window.dispatchEvent(new PopStateEvent("popstate"));
  await screen.findByRole("textbox", { name: "Matching code" });
  expect(screen.queryByLabelText("Browser approval details")).toBeNull();
});

test("a link bookmark cannot start a provider request from a shared visit", async () => {
  open("/settings?view=link-github", [], { session: user });
  const card = await screen.findByRole("region", { name: "Link GitHub" });
  expect(within(card).getByRole("alert").dataset["code"]).toBe("shared");
  expect(within(card).queryByRole("button")).toBeNull();
  expect(screen.getByRole("link", { name: "Your sign-in" }).getAttribute("href")).toBe("/settings?view=your-sign-in");
});

test("a signed-in browsers bookmark opens General and returns to Your sign-in", async () => {
  open("/settings?view=signed-in-browsers", [], { session: { ...user, remembered: true } });
  const card = await screen.findByRole("region", { name: "Signed-in browsers" });
  await waitFor(() => expect(document.activeElement === card).toBe(true));
  expect(tabs().getByRole("link", { current: "page" }).getAttribute("href")).toBe("/settings");
  const passkeys = await screen.findByRole("link", { name: "Go to passkeys" });
  expect(passkeys.getAttribute("href")).toBe("/settings?view=your-sign-in#passkeys");
  fireEvent.click(screen.getByRole("link", { name: "Your sign-in" }));
  const profile = await screen.findByRole("region", { name: "Your sign-in" });
  await waitFor(() => expect(document.activeElement === profile).toBe(true));
  expect(location.search).toBe("?view=your-sign-in");
});

test.each([
  { session: admin, label: "Manage stores" },
  { session: user, label: "View stores" },
])(
  "$label opens Stores from General and browser Back returns focus to the current category",
  async ({ session, label }) => {
    open("/settings", [filament, printers], { session, stores: true });
    const entry = await screen.findByRole("region", { name: "Stores" });
    const link = within(entry).getByRole("link", { name: label });
    expect(link.getAttribute("href")).toBe("/settings?view=stores");
    fireEvent.click(link);
    await screen.findByRole("listitem", { name: savedStore.name });
    expect(screen.queryByRole("link", { name: label })).toBeNull();
    expect(location.search).toBe("?view=stores");

    window.history.back();
    await waitFor(() => {
      const general = tabs().getByRole("link", { name: "General", current: "page" });
      expect(document.activeElement === general).toBe(true);
    });
    expect(within(screen.getByRole("region", { name: "Stores" })).getByRole("link", { name: label })).toBe(link);
  },
);

test.each([
  ["/settings?view=stores&action=add", "Add store"],
  [`/settings?view=stores&action=edit&store=${savedStore.id}`, "Edit store"],
  [`/settings?view=stores&action=archive&store=${savedStore.id}`, `Archive ${savedStore.name}?`],
] as const)("an Admin can open %s, return to the list, then return to the General bookmark", async (address, title) => {
  open(address, [filament], { stores: true });
  const editor = await screen.findByRole("region", { name: title });
  expect(document.activeElement === editor).toBe(true);
  const back = screen.getByRole("link", { name: "Stores" });
  expect(back.getAttribute("href")).toBe("/settings?view=stores");
  fireEvent.click(back);
  await screen.findByRole("listitem", { name: savedStore.name });
  const general = screen.getByRole("link", { name: "General", current: false });
  expect(general.getAttribute("href")).toBe("/settings#stores");
  fireEvent.click(general);
  const manage = await screen.findByRole("link", { name: "Manage stores" });
  await waitFor(() =>
    expect(within(screen.getByRole("region", { name: "Stores" })).getByRole("link", { name: "Manage stores" })).toBe(
      manage,
    ),
  );
  expect(document.activeElement === screen.getByRole("region", { name: "Stores" })).toBe(true);
  expect(location.hash).toBe("#stores");
});

test.each(["action=add", `action=edit&store=${savedStore.id}`, `action=archive&store=${savedStore.id}`])(
  "a member cannot turn %s into a writable Stores screen",
  async (action) => {
    open(`/settings?view=stores&${action}`, [filament], { session: user, stores: true });
    await screen.findByRole("listitem", { name: savedStore.name });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add store" })).toBeNull();
    expect(screen.getByRole("link", { name: "General", current: false }).getAttribute("href")).toBe("/settings#stores");
  },
);

test("a malformed Admin editor address falls back to the directory", async () => {
  open("/settings?view=stores&action=edit&store=invalid", [filament], { stores: true });
  await screen.findByRole("listitem", { name: savedStore.name });
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: `Edit ${savedStore.name}` }).disabled).toBe(false);
});

test.each([
  { session: admin, role: "Admin" },
  { session: user, role: "member" },
])("without the capability a Stores editor address leaves General visible for a $role", async ({ session }) => {
  open("/settings?view=stores&action=add", [projects], { session, stores: false });
  await screen.findByRole("region", { name: "Release updates" });
  expect(screen.queryByRole("region", { name: "Stores" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Add store" })).toBeNull();
  expect(screen.queryByRole("link", { name: "General", current: false })).toBeNull();
});

test("only an installed owner's card declaration can select its category from Help", () => {
  const installed = [
    {
      id: "projects",
      apiBase: "/api/projects/",
      help: {
        label: "Library",
        index: "/library/help/index.json",
        ids: ["projects.example"],
        settingsHelp: { example: "projects.example", detail: "projects.example#section" },
      },
    },
  ];
  const url = new URL("https://example.test/settings#example");
  expect(readSettingsAddress(url, installed)).toEqual({ category: "projects", target: "example", overlays: false });
  expect(readSettingsAddress(url, [])).toEqual({ category: "general", target: undefined, overlays: false });
  url.hash = "detail";
  expect(readSettingsAddress(url, installed)).toEqual({ category: "general", target: undefined, overlays: false });
  url.hash = "people";
  expect(readSettingsAddress(url, installed)).toEqual({ category: "general", target: "people", overlays: false });
  // The theme moved to the sidebar, so an old Appearance bookmark opens General without a target.
  url.hash = "appearance";
  expect(readSettingsAddress(url, installed)).toEqual({ category: "general", target: undefined, overlays: false });
});

test("an overlay bookmark selects the builder or link recovery, never a previously issued URL", () => {
  const installed = runtime.installed;
  const url = new URL("https://example.test/settings#overlay-source");
  expect(readSettingsAddress(url, installed)).toEqual({
    category: "printers",
    target: "overlay-source",
    overlays: true,
  });
  url.hash = "overlay-browser-source";
  expect(readSettingsAddress(url, installed)).toEqual({
    category: "printers",
    target: "overlay-tokens",
    overlays: true,
  });
});

test("bundled labels match approved categories and open a Projects bookmark as Library", async () => {
  open("/settings?category=projects", [printers, filament, projects], { notifications: true });
  await screen.findByRole("navigation", { name: "Settings categories" });
  expect(labels()).toEqual(["General", "Printers", "Filament", "Library", "Notifications", "Storage"]);
  expect(tabs().getByRole("link", { name: "Library", current: "page" }).getAttribute("href")).toBe(
    "/settings?category=projects",
  );
  await screen.findByRole("textbox", { name: "Example owner draft" });
  expect(placed.map(({ tag }) => tag).sort()).toEqual(["projects-connected-account", "projects-settings"]);
});

test("Devices requires an explicit capability and drops the provider draft on permission loss", async () => {
  const page = open("/settings?category=devices", [filament], { invoiceAi: false });
  await screen.findByRole("navigation", { name: "Settings categories" });
  expect(tabs().queryByRole("link", { name: "Devices" })).toBeNull();
  const { devices } = simulatedDevices(false);
  if (!page.settingsContext) throw new Error("Missing session");
  page.settingsContext = { ...page.settingsContext, devices };
  fireEvent.click(await screen.findByRole("button", { name: "Add connection" }));
  fireEvent.click(await screen.findByRole("button", { name: "HomeKit" }));
  const input = await screen.findByLabelText<HTMLInputElement>("Eight-digit setup code");
  fireEvent.input(input, { target: { value: "00335566" } });
  runtime.setSession(user);
  page.settingsContext = { ...page.settingsContext, session: user };
  await waitFor(() => expect(input.isConnected).toBe(false));
  expect(input.value).toBe("");
  expect(tabs().queryByRole("link", { name: "Devices" })).toBeNull();
  expect(screen.getByRole("status").dataset["code"]).toBe("devices_denied");
});

test("Devices hands an exact target to an advertised owner and restores the assignment on Cancel", async () => {
  const kit = simulatedDevices();
  const owner = { ...filament, settingsSections: [...filament.settingsSections, "filament-device-links"] };
  open("/settings?category=devices", [owner], { devices: kit.devices });
  const contribution = async () => {
    await screen.findByRole("textbox", { name: "Example owner draft" });
    const placement = placed.findLast(({ tag, element }) => tag === "filament-device-links" && element.isConnected);
    const flow = placement?.element.settings?.bindingFlow;
    if (!flow) throw new Error("Expected installed binding contribution");
    return flow;
  };
  const click = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
  const destination = kit.records[0];
  if (!destination) throw new Error("Missing dryer");
  const link = { destination, assignments: destination.assignments };
  (await contribution()).open("filament", link);
  await waitFor(() => expect(window.location.search).toBe("?category=filament&view=devices"));
  (await contribution()).change("filament", link);
  await click("Cancel");
  expect((await contribution()).link).toEqual(link);
  (await contribution()).change("filament", link);
  await click("Home Assistant");
  await click("Home Assistant outlet · Power");
  const review = await contribution();
  expect(review.link).toEqual(link);
  expect(review.candidate?.target.revision).toBe("config-core");
  review.done();
  await click("Find devices");
  await click("Bench meter");
  await click("Bench meter · Power");
  const selection = await contribution();
  expect(selection.link).toBeUndefined();
  selection.open("filament", link);
  await waitFor(() => expect(window.location.search).toBe("?category=filament&view=devices"));
  const opened = await contribution();
  expect(opened.candidate?.target.endpoint.source).toBe("direct");
  window.history.back();
  await screen.findByRole("button", { name: "Add connection" });
  expect((await contribution()).link).toBeUndefined();
  (await contribution()).deny();
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("denied");
});

test("Notifications opens from Help without Printers and clears the editor on permission loss", async () => {
  const page = open("/settings#notifications", [filament], { notifications: true, capture: true });
  const add = await screen.findByRole("button", { name: "Add destination" });
  expect(labels()).toEqual(["General", "Filament", "Notifications", "Capture", "Storage"]);
  await waitFor(() => expect(document.activeElement?.id).toBe("notifications"));
  fireEvent.click(screen.getByRole("button", { name: "Learn more" }));
  await waitFor(() =>
    expect(placed.find(({ tag }) => tag === "help-panel")?.element.getAttribute("entry")).toBe(
      "settings.notifications",
    ),
  );
  fireEvent.click(add);
  fireEvent.click(await screen.findByRole("button", { name: "ntfy" }));
  const input = await screen.findByLabelText<HTMLInputElement>("Access token (optional)");
  input.value = "draft";
  if (!page.settingsContext) throw new Error("Expected an open visit");
  runtime.setSession(user);
  page.settingsContext = { ...page.settingsContext, session: user };
  await waitFor(() => expect(input.isConnected).toBe(false));
  expect(input.value).toBe("");
  expect(tabs().queryByRole("link", { name: "Notifications" })).toBeNull();
  expect(screen.getByRole("status").dataset["code"]).toBe("notifications_denied");
});

test("standalone Projects does not place or label absent owners even with a Filament bookmark", async () => {
  open("/settings?category=filament", [projects], { invoiceAi: false });
  await screen.findByRole("heading", { name: "Release updates" });
  expect(labels()).toEqual(["General", "Library", "Storage"]);
  expect(tabs().getByRole("link", { name: "General", current: "page" })).toBeTruthy();
  expect(placed.every(({ owner }) => owner === "projects")).toBe(true);
  expect(screen.queryByText("Filament settings are not available here.")).toBeNull();
});

test("Storage bookmark selects its own pane without placing Library, including a User return", async () => {
  open("/settings#storage", [projects], { session: user, invoiceAi: false });
  const region = await screen.findByRole("region", { name: "Storage" });
  expect(tabs().getByRole("link", { name: "Storage", current: "page" }).getAttribute("href")).toBe(
    "/settings?category=storage",
  );
  await waitFor(() => expect(document.activeElement?.id).toBe("storage"));
  expect(within(region).getByRole("status").dataset["state"]).toBe("user");
  expect(placed).toEqual([]);
});

test("the Capture bookmark opens the installed Admin editor and its Help; losing the capability clears the draft", async () => {
  const page = open("/settings#capture", [], { capture: true });
  const button = await screen.findByRole("button", { name: "New profile" });
  expect(tabs().getByRole("link", { name: "Capture", current: "page" }).getAttribute("href")).toBe(
    "/settings?category=capture",
  );
  await waitFor(() => expect(document.activeElement?.id).toBe("capture"));
  fireEvent.click(button);
  const name = await screen.findByRole<HTMLInputElement>("textbox", { name: "Profile name" });
  fireEvent.input(name, { target: { value: "Private" } });
  const editor = screen.getByRole("region", { name: "New capture profile" });
  fireEvent.click(within(editor).getByRole("button", { name: "Learn more" }));
  await waitFor(() =>
    expect(placed.find(({ tag }) => tag === "help-panel")?.element.getAttribute("entry")).toBe("settings.capture"),
  );
  if (!page.settingsContext) throw new Error("Expected a Settings context");
  page.settingsContext = { ...page.settingsContext, capture: false };
  await waitFor(() => expect(name.isConnected).toBe(false));
  expect(tabs().queryByRole("link", { name: "Capture" })).toBeNull();
  expect(tabs().getByRole("link", { current: "page" }).getAttribute("href")).toBe("/settings");
});

test.each([
  { session: user, capture: true },
  { session: admin, capture: false },
])("a Capture deep link with capability $capture falls back to General without both grants", async (fields) => {
  open("/settings?category=capture", [printers, filament], fields);
  await screen.findByRole("heading", { name: "Release updates" });
  expect(tabs().getByRole("link", { current: "page" }).getAttribute("href")).toBe("/settings");
  expect(tabs().queryByRole("link", { name: "Capture" })).toBeNull();
  expect(screen.queryByRole("button", { name: "New profile" })).toBeNull();
});

test("standalone Projects retains a storage draft across category navigation but not a session replacement", async () => {
  const page = open("/settings?category=storage", [projects], { invoiceAi: false });
  fireEvent.click(await screen.findByRole("button", { name: "Add destination" }));
  fireEvent.click(await screen.findByRole("button", { name: "Approved mount" }));
  const name = await screen.findByRole<HTMLInputElement>("textbox", { name: "Name" });
  fireEvent.input(name, { target: { value: "My mount" } });
  fireEvent.click(tabs().getByRole("link", { name: "Library" }));
  await screen.findByRole("link", { name: "Library", current: "page" });
  expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull();
  fireEvent.click(tabs().getByRole("link", { name: "Storage" }));
  const restored = await screen.findByRole<HTMLInputElement>("textbox", { name: "Name" });
  expect(restored.value).toBe("My mount");
  if (!page.settingsContext) throw new Error("Expected a Settings context");
  runtime.setSession(user);
  page.settingsContext = { ...page.settingsContext, session: user };
  await screen.findByRole("region", { name: "Storage" });
  expect(name.isConnected).toBe(false);
});

test.each([[""], [prefix]])("Slicer Settings is personal and placed only when selected at %s", async (ingressPath) => {
  const page = open(`${ingressPath}/settings`, [slicer], { session: user, ingressPath });
  const link = (await screen.findByRole("navigation", { name: "Settings categories" })).querySelector(
    `a[href="${ingressPath}/settings?category=slicer"]`,
  );
  expect(link?.textContent).toBe("Slicer");
  expect(placed).toEqual([]);
  if (!link) throw new Error("Missing Slicer category");
  fireEvent.click(link);
  const controls = await screen.findByRole("textbox", { name: "Example owner draft" });
  expect(placed.map(({ owner, tag }) => [owner, tag])).toEqual([["slicer", "slicer-settings"]]);
  expect(placed[0]?.element.settings?.session).toEqual(user);
  expect(controls.closest("[hidden]")).toBeNull();
  if (!page.settingsContext) throw new Error("Missing Settings context");
  page.settingsContext = { ...page.settingsContext, installed: [] };
  await page.updateComplete;
  expect(tabs().queryByRole("link", { name: "Slicer" })).toBeNull();
});

test("ingress User uses prefixed links and has no local identity actions", async () => {
  open(`${prefix}/settings?category=filament`, [filament], {
    session: user,
    ingressPath: prefix,
    standaloneFilament: true,
    climate: true,
  });
  await screen.findByRole("textbox", { name: "Example owner draft" });
  expect(labels()).toEqual(["General", "Filament", "Storage"]);
  expect(
    tabs()
      .getAllByRole("link")
      .map((link) => link.getAttribute("href")),
  ).toEqual([`${prefix}/settings`, `${prefix}/settings?category=filament`, `${prefix}/settings?category=storage`]);
  expect(placed[0]?.element.settings?.session).toEqual(user);
});

test.each(["filament", "printers", "storage"])(
  "a signed-out visitor never receives private Settings placements at %s",
  async (category) => {
    open(`/settings?category=${category}`, [printers, filament, projects], { session: null });
    expect((await screen.findByRole("status")).textContent?.trim().length).toBeGreaterThan(0);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(placed).toEqual([]);
  },
);

test("a User can return to General when no Printers preference cards are available", async () => {
  open("/settings?category=printers", [printers], { session: user });
  const section = await screen.findByRole("textbox", { name: "Example owner draft" });
  const contribution = placed.find(({ tag }) => tag === "printers-settings")?.element;
  if (!contribution?.settings) throw new Error("Missing User's Printers contribution");
  contribution.settings.reportAvailable(false);
  await waitFor(() => expect(tabs().queryByRole("link", { name: "Printers" }) === null).toBe(true));
  expect(tabs().getByRole("link", { name: "General", current: "page" }).getAttribute("href")).toBe("/settings");
  expect(section.closest("[hidden]") !== null).toBe(true);
});

test.each(["/settings?category=printers&view=overlays", "/settings#overlay-source"])(
  "a User cannot open the Admin overlays view at %s",
  async (url) => {
    open(url, [printers], { session: user });
    await screen.findByRole("textbox", { name: "Example owner draft" });
    expect(placed.map(({ tag }) => tag)).toEqual(["printers-settings"]);
  },
);

test("an Admin opens the overlays publication without loading the Printers Settings cards", async () => {
  open("/settings?category=printers&view=overlays", [printers, filament, projects]);
  await screen.findByRole("textbox", { name: "Example owner draft" });
  expect(placed.map(({ tag }) => tag)).toEqual(["printers-streaming-overlays"]);
  expect(screen.queryByRole("navigation", { name: "Settings categories" })).toBeNull();
});

test("a User without invoice reading has no empty Filament category", async () => {
  open("/settings?category=filament", [filament], { session: user, invoiceAi: false });
  await screen.findByRole("heading", { name: "Release updates" });
  expect(labels()).toEqual(["General", "Storage"]);
  expect(placed).toEqual([]);
});

test("a failed installed module does not hide the rest of Settings", async () => {
  failedTag = "filament-settings";
  open("/settings?category=filament", [filament]);
  const notice = await screen.findByText("These settings could not load. Reload the page to try again.");
  expect(notice.getAttribute("role")).toBe("alert");
  expect(tabs().getByRole("link", { name: "Filament", current: "page" })).toBeTruthy();
  fireEvent.click(tabs().getByRole("link", { name: "General" }));
  await screen.findByRole("heading", { name: "Release updates" });
  expect(notice.closest("[hidden]")).toBeTruthy();
});

test("unavailable Library sections restore focus to General without removing the owner", async () => {
  open("/settings?category=projects", [projects]);
  await screen.findByRole("textbox", { name: "Example owner draft" });
  const library = tabs().getByRole("link", { name: "Library", current: "page" });
  library.focus();
  const main = placed.find(({ tag }) => tag === "projects-settings");
  const account = placed.find(({ tag }) => tag === "projects-connected-account");
  if (!main?.element.settings || !account?.element.settings) throw new Error("Missing installed Projects placement");
  main.element.settings.reportAvailable(false);
  account.element.settings.reportAvailable(false);
  await screen.findByText("Library settings are not available here.");
  expect(tabs().queryByRole("link", { name: "Library" })).toBeNull();
  await waitFor(() =>
    expect(document.activeElement === tabs().getByRole("link", { name: "General", current: "page" })).toBe(true),
  );
  expect(window.location.search).toBe("?category=projects");
});

test("history does not steal focus an owner has already restored before the next frame", async () => {
  open("/settings?category=filament", [filament]);
  const draft = await screen.findByRole("textbox", { name: "Example owner draft" });
  fireEvent.click(tabs().getByRole("link", { name: "General" }));
  await screen.findByRole("heading", { name: "Release updates" });

  window.history.replaceState(null, "", "/settings?category=filament");
  window.dispatchEvent(new PopStateEvent("popstate"));
  await screen.findByRole("textbox", { name: "Example owner draft" });
  draft.focus();
  await new Promise((resolve) => window.requestAnimationFrame(resolve));
  expect(document.activeElement === draft).toBe(true);
});

test("category history retains an editor, while a replacement session discards it", async () => {
  const page = open("/settings?category=filament", [filament]);
  const draft = await screen.findByRole<HTMLInputElement>("textbox", { name: "Example owner draft" });
  fireEvent.input(draft, { target: { value: "unsaved" } });
  fireEvent.click(tabs().getByRole("link", { name: "General" }));
  await screen.findByRole("heading", { name: "Release updates" });
  expect(draft.isConnected).toBe(true);
  expect(screen.queryByRole("textbox", { name: "Example owner draft" })).toBeNull();

  window.history.back();
  await waitFor(() =>
    expect(document.activeElement === tabs().getByRole("link", { name: "Filament", current: "page" })).toBe(true),
  );
  expect(screen.getByRole("textbox", { name: "Example owner draft" })).toBe(draft);
  expect(draft.value).toBe("unsaved");

  page.settingsContext = {
    session: user,
    installed: [filament],
    ingressPath: "",
    standaloneFilament: true,
    climate: false,
    invoiceAi: true,
    aiProviders: true,
  };
  runtime.setSession(user);
  await waitFor(() => expect(draft.isConnected).toBe(false));
  const replacement = await screen.findByRole<HTMLInputElement>("textbox", { name: "Example owner draft" });
  expect(replacement.value).toBe("");
});

test("an account return is captured once and the address is reduced to its bookmark", async () => {
  open("/settings?category=projects&community=connected#community-accounts", [projects]);
  await screen.findByRole("textbox", { name: "Example owner draft" });
  expect(placed[0]?.element.settings?.returnUrl.searchParams.get("community")).toBe("connected");
  expect(window.location.search + window.location.hash).toBe("?category=general#connected-accounts");
  expect(document.activeElement).toBe(screen.getByRole("region", { name: "Connected accounts" }));
});

test("a Printers-only release clears the private account visit when leaving the document", async () => {
  open("/settings?prusa=connected", [printers], { invoiceAi: false });
  const card = within(await screen.findByRole("region", { name: "Connected accounts" }));
  const oldEditor = await card.findByRole("textbox", { name: "Example owner draft" });
  expect(card.getByText("Your profile")).toBeTruthy();
  expect(card.queryByText("Public search and manual imports work without an account.")).toBeNull();
  expect(screen.getAllByRole("region", { name: "Connected accounts" })).toHaveLength(1);
  expect(placed.map(({ tag }) => tag)).toEqual(["printers-connected-account"]);
  expect(placed[0]?.element.settings?.returnUrl.searchParams.get("prusa")).toBe("connected");
  window.dispatchEvent(Object.assign(new PageTransitionEvent("pagehide"), { persisted: true }));
  await waitFor(() => expect(oldEditor.isConnected).toBe(false));
  window.dispatchEvent(Object.assign(new PageTransitionEvent("pageshow"), { persisted: true }));
  await screen.findByRole("textbox", { name: "Example owner draft" });
  expect(placed.at(-1)?.element.settings?.returnUrl.searchParams.has("prusa")).toBe(false);
});

test("a permission refresh preserves the same visit but a changed grant replaces it", async () => {
  const context: SettingsContext = {
    session: user,
    installed: [filament],
    ingressPath: "",
    standaloneFilament: true,
    climate: false,
    invoiceAi: true,
    aiProviders: true,
  };
  const page = open("/settings?category=filament", [filament], context);
  const preserved = await screen.findByRole("textbox", { name: "Example owner draft" });
  page.settingsContext = { ...context };
  await page.updateComplete;
  expect(preserved.isConnected).toBe(true);
  const changed: Session = { ...user, access: { role: "user", profile: "grace", version: 0, printer_ids: ["p1"] } };
  page.settingsContext = { ...context, session: changed };
  runtime.setSession(changed);
  await page.updateComplete;
  expect(preserved.isConnected).toBe(false);
  await screen.findByRole("textbox", { name: "Example owner draft" });
});

test("a standalone Admin's Filament settings depend only on verified access", async () => {
  open("/settings?category=filament", [filament], { standaloneFilament: true });
  await screen.findByRole("textbox", { name: "Example owner draft" });
  expect(placed[0]?.element.settings?.session).toEqual(admin);
});

test("Settings leaves Sign out and the theme to the sidebar", async () => {
  open("/settings", [], { invoiceAi: false });
  await screen.findByRole("heading", { name: "Release updates" });
  expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
  expect(screen.queryByRole("radiogroup", { name: "Theme" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Appearance" })).toBeNull();
});

test("packs cards by shortest column without reordering them", () => {
  expect(pack([300, 120, 100, 250], 2, 16)).toEqual([
    { column: 0, top: 0 },
    { column: 1, top: 0 },
    { column: 1, top: 136 },
    { column: 1, top: 252 },
  ]);
});

function measuredCard(height: number) {
  const node = document.createElement("section");
  const size = () => (node.hidden ? 0 : height);
  Object.defineProperty(node, "offsetHeight", { get: size });
  node.getBoundingClientRect = () => new DOMRect(0, 0, 300, size());
  return node;
}

class Measurements implements ResizeObserver {
  readonly observing = new Set<Element>();

  constructor(private readonly changed: ResizeObserverCallback) {}

  observe(node: Element) {
    this.observing.add(node);
  }

  unobserve(node: Element) {
    this.observing.delete(node);
  }

  disconnect() {
    this.observing.clear();
  }

  resize(target: Element) {
    const entry: ResizeObserverEntry = {
      target,
      contentRect: target.getBoundingClientRect(),
      borderBoxSize: [],
      contentBoxSize: [],
      devicePixelContentBoxSize: [],
    };
    this.changed([entry], this);
  }
}

test("wide Settings pack visible cards; a phone and a removed card restore normal flow", async () => {
  const root = document.createElement("div");
  const grid = document.createElement("div");
  grid.className = "settings-page-columns";
  grid.style.setProperty("--columns", "2");
  grid.style.columnGap = "20px";
  root.append(grid);
  const first = measuredCard(280);
  const second = measuredCard(100);
  const third = measuredCard(150);
  const hidden = measuredCard(180);
  hidden.hidden = true;
  grid.append(first, second, third, hidden);
  document.body.append(root);
  let observer: Measurements | undefined;
  const Original = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class extends Measurements {
    constructor(changed: ResizeObserverCallback) {
      super(changed);
      observer = this;
    }
  };
  const stop = observeColumns(root);
  globalThis.ResizeObserver = Original;
  try {
    if (!observer) throw new Error("Expected Settings to observe its card grid");
    observer.resize(grid);
    expect(grid.hasAttribute("data-packed")).toBe(true);
    expect(first.style.gridColumn).toBe("1");
    expect(second.style.gridColumn).toBe("2");
    expect(third.style.gridColumn).toBe("2");
    expect(third.style.gridRow).toBe("121 / span 150");
    expect(hidden.style.gridRow).toBe("");
    expect([...grid.children]).toEqual([first, second, third, hidden]);

    grid.style.setProperty("--columns", "1");
    observer.resize(grid);
    expect(grid.hasAttribute("data-packed")).toBe(false);
    expect(third.style.gridRow).toBe("");
    expect(third.style.gridColumn).toBe("");

    third.remove();
    await waitFor(() => expect(observer?.observing.has(third)).toBe(false));
  } finally {
    stop();
    root.remove();
  }
  expect(observer?.observing.size).toBe(0);
});

test("a move to another app's address neither changes the category nor tidies that address", async () => {
  open("/settings?category=filament", [filament]);
  await screen.findByRole("textbox", { name: "Example owner draft" });
  const other = "/library?community=returned";
  window.history.pushState(null, "", other);
  window.dispatchEvent(new PopStateEvent("popstate"));
  expect(location.pathname + location.search).toBe(other);
  expect(tabs().getByRole("link", { name: "Filament" }).getAttribute("aria-current")).toBe("page");
});
