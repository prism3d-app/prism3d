import { afterEach, expect, spyOn, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { runtimeFor } from "../../../../shared/web/src/runtime";
import type { Product } from "../../src/frame/frame";
import { openRelease } from "../../src/release/shell";
import { fakeApi } from "./fake-api";
import { inComposition } from "./release-document";
import { releaseFixture } from "./release-fixture";
import { groupLink, workspaceLink } from "./workspace-links";

const path = "/api/session/permissions";
const permissions = `GET ${path}`;
const admin = { role: "admin", profile: "ada", version: 0, printer_ids: null };
const member = { ...admin, role: "member" };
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

function placed(tag: string) {
  return waitFor(() => {
    const page = document.querySelector<HTMLElement>(`main > ${tag}`);
    if (!page) throw new Error(`${tag} is not placed`);
    return page;
  });
}

const queue = () => groupLink("Printers", "Print queue");
const current = () => document.querySelector('.sidebar [aria-current="page"]')?.getAttribute("aria-label");

/** Add a link to the page and click it. True when the shell opened it, false when the browser would. */
function click(href: string, attributes: Record<string, string> = {}, init: MouseEventInit = {}) {
  const link = document.createElement("a");
  link.href = href;
  for (const [name, value] of Object.entries(attributes)) link.setAttribute(name, value);
  document.querySelector("main")?.append(link);
  let opened = false;
  const end = (event: Event) => {
    opened = event.defaultPrevented;
    event.preventDefault();
  };
  window.addEventListener("click", end, { once: true });
  fireEvent.click(link, init);
  link.remove();
  return opened;
}

function goBack(address: string) {
  window.history.replaceState(null, "", address);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

test("a sidebar link opens its section in the same page, with its focus, title and place in the sidebar", async () => {
  fakeApi({ [permissions]: { body: member } });
  await open("/help");
  const help = await placed("help-page");
  const frame = document.querySelector("prism3d-frame");
  expect(document.title).toBe("Help · Prism3D");
  fireEvent.click(await queue());
  await placed("production-page");
  expect(location.pathname).toBe("/printers/queue");
  expect(help.isConnected).toBe(false);
  expect(document.querySelector("prism3d-frame") === frame).toBe(true);
  const main = document.querySelector("main");
  expect(document.activeElement === main).toBe(true);
  main?.blur();
  expect(main?.hasAttribute("tabindex")).toBe(false);
  expect(document.title).toBe("Print queue · Prism3D");
  await waitFor(() => expect(current()).toBe("Print queue"));
});

test("Back opens the section it leaves for, and leaves a section's own history to its page", async () => {
  fakeApi({ [permissions]: { body: member } });
  await open("/help");
  await placed("help-page");
  expect(click("/filament/spools/K7Q2M")).toBe(true);
  const filament = await placed("filament-inventory");
  goBack("/filament/spools");
  expect(await placed("filament-inventory")).toBe(filament);
  goBack("/printers/queue");
  await placed("production-page");
  expect(filament.isConnected).toBe(false);
  await waitFor(() => expect(current()).toBe("Print queue"));
});

test("a page that does not follow the address is opened again for another one", async () => {
  fakeApi({ [permissions]: { body: member } });
  await open("/help");
  const index = await placed("help-page");
  expect(click("/help/filament/places")).toBe(true);
  const article = await placed("help-page");
  expect(article === index).toBe(false);
  expect(click("/help/filament/places#shelves")).toBe(false);
  goBack("/help");
  expect((await placed("help-page")) === article).toBe(false);
});

test("the browser keeps every click that is not a plain move to an installed page", async () => {
  fakeApi({ [permissions]: { body: member } });
  await open("/help");
  const page = await placed("help-page");
  expect(click("/printers/queue", {}, { ctrlKey: true })).toBe(false);
  expect(click("/printers/queue", {}, { button: 1 })).toBe(false);
  expect(click("/printers/queue", { target: "_blank" })).toBe(false);
  expect(click("/printers/queue", { download: "" })).toBe(false);
  for (const href of [
    "https://example.com/printers/queue",
    "/overlay",
    "/login?next=%2Fhelp",
    "/api/files/one",
    "/filament/no-such-page",
    "/printers/timelapses",
  ]) {
    expect([href, click(href)]).toEqual([href, false]);
  }
  expect(page.isConnected).toBe(true);
  expect(location.pathname).toBe("/help");
});

test("an Admin's page opens here for an Admin, and a guest's private address goes to the server", async () => {
  const api = fakeApi({ [permissions]: { body: admin } });
  await open("/help");
  await placed("help-page");
  expect(click("/printers/timelapses")).toBe(true);
  await placed("printers-timelapses");
  close?.();

  api.route(permissions, { body: { role: "guest" } });
  await open("/help");
  const page = await placed("help-page");
  expect(click("/settings")).toBe(false);
  using reload = spyOn(location, "reload").mockImplementation(() => {});
  goBack("/workspace/library");
  expect(reload).toHaveBeenCalledTimes(1);
  expect(page.isConnected).toBe(true);
});

test("moving quickly ends on the last section chosen", async () => {
  fakeApi({ [permissions]: { body: member } });
  await open("/help");
  await placed("help-page");
  const slow = Promise.withResolvers<HTMLElement>();
  const late = document.createElement("div");
  {
    using _ = spyOn(runtimeFor(document), "place").mockImplementationOnce(() => slow.promise);
    fireEvent.click(await workspaceLink("Library"));
    await screen.findByText("Loading Library…");
    fireEvent.click(await queue());
  }
  const production = await placed("production-page");
  slow.resolve(late);
  await slow.promise;
  await Promise.resolve();
  expect(late.isConnected).toBe(false);
  expect(production.isConnected).toBe(true);
});

test("a section that cannot load says so, and the other sections still open", async () => {
  fakeApi({ [permissions]: { body: member } });
  await open("/help");
  await placed("help-page");
  {
    using _ = spyOn(runtimeFor(document), "place").mockRejectedValueOnce(new Error("missing module"));
    fireEvent.click(await workspaceLink("Library"));
    expect((await screen.findByRole("alert")).dataset["error"]).toBe("publication_unavailable");
  }
  fireEvent.click(await queue());
  await placed("production-page");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("Back during an outage opens its section once access is verified again", async () => {
  const api = fakeApi({ [permissions]: { body: member } });
  await open("/filament/spools/K7Q2M");
  const filament = await placed("filament-inventory");
  api.route(permissions, { status: 503 });
  fireEvent(window, new Event("focus"));
  const retry = await screen.findByRole("button", { name: "Retry" });
  goBack("/printers/queue");
  expect(click("/help")).toBe(false);
  expect(filament.isConnected).toBe(false);
  expect(document.querySelector("production-page")).toBeNull();
  api.route(permissions, { body: member });
  fireEvent.click(retry);
  await placed("production-page");
});

test("under Home Assistant, only addresses beneath the add-on's own prefix open here", async () => {
  html.dataset["filamentHost"] = "home-assistant";
  html.dataset["ingressPath"] = prefix;
  fakeApi({ [`GET ${prefix}${path}`]: { body: member } });
  await inComposition(releaseFixture(["filament", "help", "settings"]), async () => {
    await open("/help", "filament");
    await placed("help-page");
    expect(document.title).toBe("Help · Filament by Prism3D");
    expect(click("/settings")).toBe(false);
    expect(click(`${prefix}/filament/spools`)).toBe(true);
    await placed("filament-inventory");
    expect(document.title).toBe("Filament by Prism3D");
    expect(click(`${prefix}/settings`)).toBe(true);
    await placed("settings-page");
    expect(location.pathname).toBe(`${prefix}/settings`);
  });
});
