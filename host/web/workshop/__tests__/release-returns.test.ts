import { afterEach, beforeEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { runtimeFor } from "../../../../shared/web/src/runtime";
import type { Product } from "../../src/frame/frame";
import { openRelease } from "../../src/release/shell";
import { fakeApi } from "./fake-api";
import { inComposition } from "./release-document";
import { helpArticles, helpIndex, releaseFixture } from "./release-fixture";
import { TestHistory } from "./test-history";
import { groupLink, workspaceLink } from "./workspace-links";

const path = "/api/session/permissions";
const queue = "/printers/queue";
const permissions = `GET ${path}`;
const admin = { role: "admin", profile: "ada", version: 0 };
const html = document.documentElement;
const prefix = "/api/hassio_ingress/fixture";
let close: (() => void) | undefined;
let visits: TestHistory;

beforeEach(() => {
  visits = new TestHistory();
});

afterEach(() => {
  close?.();
  close = undefined;
  visits.remove();
  delete html.dataset["filamentHost"];
  delete html.dataset["ingressPath"];
});

const helpApi = (routes: Parameters<typeof fakeApi>[0]) =>
  fakeApi({ [`GET ${helpIndex}`]: { body: helpArticles }, ...routes });

async function open(address: string, product: Product = "prism3d") {
  window.history.replaceState(null, "", (html.dataset["ingressPath"] ?? "") + address);
  const root = document.createElement("div");
  document.body.append(root);
  close = await openRelease(root, product);
}

const tags = {
  "All printers": "printers-workshop",
  Timelapses: "printers-timelapses",
  "My spools": "filament-inventory",
  Places: "filament-inventory",
  Library: "projects-page",
  Discover: "projects-page",
  Production: "production-page",
  Help: "help-page",
  Settings: "settings-page",
};
type Section = keyof typeof tags;

function placed(tag: string) {
  return waitFor(() => {
    const page = document.querySelector<HTMLElement>(`main > ${tag}`);
    if (!page) throw new Error(`${tag} is not placed`);
    return page;
  });
}

const sidebar = () => document.querySelector<HTMLElement>("prism3d-frame > .sidebar") ?? document.body;
const labelOf = (name: Section) => (name === "Production" ? "Print queue" : name);
const destination = (name: Section) => within(sidebar()).getByRole("link", { name: labelOf(name) });
const address = () => location.pathname + location.search + location.hash;
const groups = {
  "All printers": "Printers",
  Timelapses: "Printers",
  Production: "Printers",
  "My spools": "Filament",
  Places: "Filament",
  Library: "Workspace",
  Discover: "Workspace",
  Help: undefined,
  Settings: undefined,
} as const;

/** Choose a destination in the sidebar. Returns the address it opened. */
async function choose(name: Section) {
  const group = groups[name];
  const link = group ? await groupLink(group, labelOf(name)) : destination(name);
  fireEvent.click(link);
  await placed(tags[name]);
  await waitFor(() => expect(destination(name).getAttribute("aria-current")).toBe("page"));
  return address();
}

/** A page moves within its own section. */
const moveTo = (to: string) => window.history.pushState(null, "", to);

function scrollTo(top: number) {
  window.scrollTo(0, top);
  window.dispatchEvent(new Event("scroll"));
}

function follow(href: string) {
  const link = document.createElement("a");
  link.href = href;
  document.querySelector("main")?.append(link);
  fireEvent.click(link);
}

/** Let the shell hear what a page just showed. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The page answers that its record is gone. */
function missing(page: HTMLElement) {
  const notice = document.createElement("p");
  notice.setAttribute("data-missing", "");
  page.append(notice);
}

test("Filament sections return separately while their links keep the start pages", async () => {
  helpApi({ [permissions]: { body: admin } });
  const spool = "/filament/spools/K7Q2M";
  await open(spool);
  await placed("filament-inventory");
  expect(await choose("Places")).toBe("/filament/places");
  moveTo("/filament/places/K7Q?show=filaments");
  expect(destination("My spools").getAttribute("href")).toBe("/filament/spools");
  expect(await choose("My spools")).toBe(spool);
  expect(destination("Places").getAttribute("href")).toBe("/filament/places");
  expect(await choose("Places")).toBe("/filament/places/K7Q?show=filaments");
  expect(visits.paths).toEqual([spool, "/filament/places", "/filament/places/K7Q", spool, "/filament/places/K7Q"]);
});

test("Back and Forward switch sections even when Filament uses the same publication for both", async () => {
  helpApi({ [permissions]: { body: admin } });
  const spool = "/filament/spools/K7Q2M";
  await open(spool);
  await placed("filament-inventory");
  await choose("Places");
  const places = await placed("filament-inventory");
  visits.go(-1);
  const resumed = await placed("filament-inventory");
  expect(resumed === places).toBe(false);
  expect(address()).toBe(spool);
  await waitFor(() => expect(destination("My spools").getAttribute("aria-current")).toBe("page"));
  visits.go(1);
  expect((await placed("filament-inventory")) === resumed).toBe(false);
  expect(address()).toBe("/filament/places");
  await waitFor(() => expect(destination("Places").getAttribute("aria-current")).toBe("page"));
});

test("the open section's own link leads to its start page", async () => {
  helpApi({ [permissions]: { body: admin } });
  await open("/help/filament/places");
  await placed(tags.Help);
  expect(await choose("Help")).toBe("/help");
  await choose("Production");
  expect(await choose("Help")).toBe("/help");
});

test.each(["CAD", "Slicer"])("%s does not replay a Library revision from its sidebar", async (editor) => {
  helpApi({ [permissions]: { body: admin } });
  const name = editor.toLowerCase();
  const start = `/workspace/${name}`;
  const selected = `${start}?project=P1&file=F1&revision=earlier`;
  await open("/workspace/library");
  await placed(tags.Library);
  follow(selected);
  await placed(`${name}-page`);
  expect(address()).toBe(selected);
  expect(await choose("Library")).toBe("/workspace/library");
  fireEvent.click(await groupLink("Workspace", editor));
  await placed(`${name}-page`);
  expect(address()).toBe(start);
});

test("Library and Discover have separate returns, even though they share one disclosure", async () => {
  helpApi({ [permissions]: { body: admin } });
  await open("/help/filament/places");
  await placed(tags.Help);
  expect(await choose("Settings")).toBe("/settings");
  moveTo("/settings?category=projects");
  expect(await choose("Help")).toBe("/help/filament/places");
  expect(await choose("Settings")).toBe("/settings");
  expect(await choose("Library")).toBe("/workspace/library");
  const project = "/workspace/library/projects/P1?view=files#revision-first";
  moveTo(project);
  expect(await choose("Discover")).toBe("/workspace/discover");
  moveTo("/workspace/discover?view=web");
  moveTo(`${queue}/uploads`);
  await choose("Production");
  expect(await choose("Library")).toBe(project);
  expect(await choose("Discover")).toBe("/workspace/discover?view=web");
});

test("a link to a page of a section, and Back, open exactly that page", async () => {
  helpApi({ [permissions]: { body: admin } });
  await open("/help/filament/places");
  await placed(tags.Help);
  await choose("Production");
  follow("/help/filament/labels");
  await placed(tags.Help);
  expect(address()).toBe("/help/filament/labels");
  await choose("Production");
  visits.go(-3);
  await placed(tags.Help);
  expect(address()).toBe("/help/filament/places");
  await choose("Production");
  expect(await choose("Help")).toBe("/help/filament/places");
});

test("Back within a section counts as the last page", async () => {
  helpApi({ [permissions]: { body: admin } });
  await open("/filament/places");
  await placed("filament-inventory");
  moveTo("/filament/places/K7Q");
  visits.go(-1);
  await choose("Production");
  expect(await choose("Places")).toBe("/filament/places");
});

test.each([
  ["My spools", "/filament/spools?q=blue", "/filament/spools/new?custom", "/filament/spools?q=blue"],
  ["My spools", "/filament/spools?q=blue", "/filament/import", "/filament/spools?q=blue"],
  [
    "My spools",
    "/filament/spools",
    "/filament/spools/K7Q2M?choose&from=printers",
    "/filament/spools/K7Q2M?from=printers",
  ],
  ["Library", "/workspace/library/projects/P1", "/workspace/library/import", "/workspace/library/projects/P1"],
  ["Library", "/workspace/library/projects/P1", "/workspace/discover", "/workspace/library/projects/P1"],
  [
    "Library",
    "/workspace/library/projects/P1",
    "/workspace/library/import?source=reference",
    "/workspace/library/projects/P1",
  ],
  ["All printers", "/?view=cameras", "/plate-check/7", "/?view=cameras"],
  ["All printers", "/", "/?prusa=connected&prusa_id=1", "/"],
  ["Timelapses", "/printers/timelapses?view=settings", "/", "/printers/timelapses?view=settings"],
] as const)("%s at %s, then %s, returns to %s without a form or a one-time action", async (name, first, last, back) => {
  helpApi({ [permissions]: { body: admin } });
  await open(first);
  await screen.findByRole("navigation", { name: "Main" });
  moveTo(last);
  await choose("Production");
  expect(await choose(name)).toBe(back);
});

test("a section returns to its scroll position, and starts at the top when it is chosen again", async () => {
  const original = window.ResizeObserver;
  class Immediate {
    constructor(private readonly changed: () => void) {}
    observe() {
      queueMicrotask(this.changed);
    }
    disconnect() {}
  }
  Object.assign(globalThis, { ResizeObserver: Immediate });
  Object.defineProperty(html, "scrollHeight", { configurable: true, value: 5000 });
  try {
    helpApi({ [permissions]: { body: admin } });
    await open("/filament/spools");
    await placed("filament-inventory");
    scrollTo(700);
    await choose("Places");
    expect(window.scrollY).toBe(0);
    await choose("My spools");
    expect(address()).toBe("/filament/spools");
    expect(window.scrollY).toBe(700);
    await choose("My spools");
    expect(window.scrollY).toBe(0);
  } finally {
    Reflect.deleteProperty(html, "scrollHeight");
    Object.assign(globalThis, { ResizeObserver: original });
  }
});

test("the start page takes the place of a page that is gone", async () => {
  helpApi({ [permissions]: { body: admin } });
  await open("/filament/places/K7Q");
  await placed("filament-inventory");
  await choose("Production");
  await choose("Places");
  const returned = await placed("filament-inventory");
  missing(returned);
  await waitFor(() => expect(returned.isConnected).toBe(false));
  await placed("filament-inventory");
  expect(address()).toBe("/filament/places");
  expect(visits.paths.slice(0, 2)).toEqual(["/filament/places/K7Q", queue]);
  expect(visits.paths).toHaveLength(3);
  await choose("Production");
  expect(await choose("Places")).toBe("/filament/places");
});

test("a page that says it is gone stays when a link opened it, the person used it, or it has moved on", async () => {
  helpApi({ [permissions]: { body: admin } });
  await open("/help/filament/places");
  const linked = await placed(tags.Help);
  missing(linked);
  await settled();
  expect(linked.isConnected).toBe(true);

  await choose("Production");
  await choose("Help");
  const used = await placed(tags.Help);
  fireEvent.keyDown(used, { key: "Tab" });
  missing(used);
  await settled();
  expect(address()).toBe("/help/filament/places");

  await choose("Production");
  await choose("Help");
  const moved = await placed(tags.Help);
  window.history.replaceState(null, "", "/help/filament/labels");
  missing(moved);
  await settled();
  expect(address()).toBe("/help/filament/labels");
  expect(moved.isConnected).toBe(true);
});

test("a page found gone during an outage waits for access before its section starts over", async () => {
  const api = helpApi({ [permissions]: { body: admin } });
  await open("/filament/places/K7Q");
  await placed(tags.Places);
  await choose("Production");
  await choose("Places");
  const returned = await placed(tags.Places);
  api.route(permissions, { status: 503 });
  fireEvent(window, new Event("focus"));
  const retry = await screen.findByRole("button", { name: "Retry" });
  missing(returned);
  await settled();
  expect(retry.isConnected).toBe(true);
  expect(address()).toBe("/filament/places/K7Q");
  api.route(permissions, { body: admin });
  fireEvent.click(retry);
  await waitFor(() => expect(address()).toBe("/filament/places"));
  expect(returned.isConnected).toBe(false);
});

test("losing access forgets every page, and an outage does not", async () => {
  const api = helpApi({ [permissions]: { body: admin } });
  await open("/help/filament/places");
  await placed(tags.Help);
  await choose("Production");
  const recover = async (status: number) => {
    api.route(permissions, { status });
    fireEvent(window, new Event("focus"));
    const retry = await screen.findByRole("button", { name: "Retry" });
    api.route(permissions, { body: admin });
    fireEvent.click(retry);
    await waitFor(() => expect(destination("Help")).toBeTruthy());
  };
  await recover(503);
  expect(await choose("Help")).toBe("/help/filament/places");
  await choose("Production");
  await recover(403);
  expect(await choose("Help")).toBe("/help");
});

test("signing out clears both nested destinations before the document is left", async () => {
  helpApi({ [permissions]: { body: admin }, "POST /logout": { status: 204 } });
  await open("/workspace/library/projects/P1#revision-first");
  await choose("Discover");
  moveTo("/workspace/discover?view=web");
  await choose("Production");
  fireEvent.submit(screen.getByRole("button", { name: "Sign out" }));
  await screen.findByRole("link", { name: "Sign in" });
  moveTo("/workspace/library/projects/old-profile");
  moveTo(queue);
  fireEvent(window, new Event("pageshow"));
  await settled();
  expect(await choose("Library")).toBe("/workspace/library");
  expect(await choose("Discover")).toBe("/workspace/discover");
});

test("the prompt about unsaved changes comes first, and Leave returns to the last page from the phone menu too", async () => {
  helpApi({ [permissions]: { body: admin } });
  await open("/help/filament/places");
  await placed(tags.Help);
  const page = document.createElement("div");
  await choose("Production");
  page.setAttribute("data-unsaved", "");
  document.querySelector("main")?.append(page);
  fireEvent.click(screen.getByRole("button", { name: "Menu" }));
  const link = await waitFor(() => {
    const found = sidebar().querySelector<HTMLElement>("nav a[aria-label=Help]");
    if (!found) throw new Error("The phone menu has no Help link");
    return found;
  });
  fireEvent.click(link);
  const leave = await screen.findByRole("button", { name: "Leave without saving" });
  expect(address()).toBe(queue);
  link.remove();
  fireEvent.click(leave);
  await placed(tags.Help);
  expect(address()).toBe("/help/filament/places");
});

test("an unsaved import asks before returning to the saved Discover address and is never resumed by Library", async () => {
  helpApi({ [permissions]: { body: admin } });
  const discover = "/workspace/discover?from=bookmark";
  const project = "/workspace/library/projects/P1#revision-first";
  await open(discover);
  await placed(tags.Discover);
  follow(project);
  await placed(tags.Library);
  const form = "/workspace/library/import?source=listing";
  follow(form);
  const editor = await placed(tags.Library);
  editor.setAttribute("data-unsaved", "");
  fireEvent.click(await workspaceLink("Discover"));
  await screen.findByRole("alertdialog", { name: "Leave without saving?" });
  expect(address()).toBe(form);
  fireEvent.click(screen.getByRole("button", { name: "Stay" }));
  expect(editor.isConnected).toBe(true);

  fireEvent.click(await workspaceLink("Discover"));
  fireEvent.click(screen.getByRole("button", { name: "Leave without saving" }));
  await placed(tags.Discover);
  expect(address()).toBe(discover);
  expect(await choose("Library")).toBe(project);
});

test("without the Navigation API, a link still remembers the page it leaves", async () => {
  visits.remove();
  helpApi({ [permissions]: { body: admin } });
  await open("/filament/places");
  await placed("filament-inventory");
  moveTo("/filament/places/K7Q");
  await choose("Production");
  expect(await choose("Places")).toBe("/filament/places/K7Q");
});

test("under Home Assistant, a section returns beneath the add-on's own prefix", async () => {
  html.dataset["filamentHost"] = "home-assistant";
  html.dataset["ingressPath"] = prefix;
  helpApi({ [`GET ${prefix}${path}`]: { body: admin } });
  await inComposition(releaseFixture(["filament", "help", "settings"]), async () => {
    await open("/help/filament/places", "filament");
    await placed(tags.Help);
    await choose("Settings");
    expect(await choose("Help")).toBe(`${prefix}/help/filament/places`);
  });
});

test("standalone Projects keeps the exact nested return below its ingress prefix", async () => {
  html.dataset["filamentHost"] = "home-assistant";
  html.dataset["ingressPath"] = prefix;
  helpApi({ [`GET ${prefix}${path}`]: { body: admin } });
  await inComposition(releaseFixture(["projects", "help", "settings"]), async () => {
    const project = "/workspace/library/projects/P1#revision-first";
    await open(project, "projects");
    await placed(tags.Library);
    expect(await choose("Discover")).toBe(`${prefix}/workspace/discover`);
    await choose("Help");
    expect(await choose("Library")).toBe(`${prefix}${project}`);
  });
});

test("the link to a running session opens its own page, not the last one in its section", async () => {
  helpApi({ [permissions]: { body: admin } });
  await open("/help/filament/find-spool");
  await placed(tags.Help);
  const session = {
    name: "Spool holder",
    address: "/help",
    state: "open" as const,
    subscribe: () => () => {},
    close() {},
  };
  const { openWork } = runtimeFor(document);
  openWork.hold(session);
  await choose("Production");
  const link = await within(sidebar()).findByRole("link", { name: "Return to Spool holder · Design open" });
  fireEvent.click(link);
  await placed(tags.Help);
  expect(address()).toBe("/help");
  await waitFor(() => expect(link.isConnected).toBe(false));
  expect(openWork.sessions).toEqual([session]);
  openWork.close(session);
});
