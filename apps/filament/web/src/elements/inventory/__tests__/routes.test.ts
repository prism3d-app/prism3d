import { expect, test } from "bun:test";
import { LitElement } from "lit";
import { saysMissing } from "../../../../../../../shared/web/__tests__/missing";
import { admin, open, screen, waitFor } from "../../../__tests__/fixture";
import { navigate } from "../../../data/location";
import { routeAt, scannedSpool } from "../../../routes";

test.each([
  ["/filament/spools", "filament-my-spools", undefined],
  ["/filament/spools/new", "filament-add-spool", undefined],
  ["/filament/spools/k7q2m", "filament-spool-detail", "K7Q2M"],
  ["/filament/catalog", "filament-catalog", undefined],
  ["/filament/catalog/vendor%2Fblend", "filament-filament-detail", "vendor/blend"],
  ["/filament/catalog/colors/light%20blue", "filament-color-detail", "light blue"],
  ["/filament/places", "filament-places", undefined],
  ["/filament/places/sh2", "filament-place-detail", "SH2"],
  ["/filament/import", "filament-import", undefined],
  ["/filament/invoice", "filament-invoice", undefined],
  ["/filament/receive", "filament-receive", undefined],
])("matches shipped route %s", (path, tag, id) => {
  const route = routeAt(path);
  expect(route?.tag).toBe(tag);
  expect(route?.id).toBe(id);
});

test("invalid identifiers are not interpreted as catalog records or aliases", () => {
  expect(routeAt("/filament/catalog/%E0%A4")).toBeUndefined();
  expect(routeAt("/filament/catalog/colors/one/two")).toBeUndefined();
  expect(routeAt("/filament/places/000")).toBeUndefined();
  expect(scannedSpool("/filament/s/k7q2m")).toBe("K7Q2M");
  expect(scannedSpool("/filament/s/00000")).toBeUndefined();
});

test("a signed-out visitor keeps the deep link for sign-in and makes no inventory request", async () => {
  const next = "/filament/receive?spools=K7Q2M";
  const { api } = await open(`${next}#private`, {}, { access: "signed-out", standalone: true });
  const signIn = await screen.findByRole("link", { name: "Sign in" });
  expect(signIn.getAttribute("href")).toBe(`/login?next=${encodeURIComponent(next)}`);
  expect(api.sent("GET", "/api/filament/spools/on-order")).toEqual([]);
  expect(api.sent("GET", "/api/filament/places")).toEqual([]);
});

test("a signed-out viewer cannot open Places, and signing out removes an admitted view", async () => {
  const { api, runtime } = await open("/filament/places", {}, { access: "signed-out" });
  await screen.findByRole("link", { name: "Sign in" });
  expect(api.sent("GET", "/api/filament/places")).toEqual([]);
  runtime.setSession({ epoch: 7, access: admin });
  await screen.findByRole("button", { name: "Add a place" });
  runtime.setSession(null);
  await screen.findByRole("link", { name: "Sign in" });
  expect(screen.queryByRole("button", { name: "Add a place" })).toBeNull();
  expect(screen.queryByRole("heading")).toBeNull();
});

test("an unknown path offers an in-app return and focuses its heading on arrival", async () => {
  const { api, shown } = await open("/filament/places");
  expect(shown.shadowRoot).toBeNull();
  await screen.findByRole("button", { name: "Add a place" });
  navigate("/filament/not-a-place");
  const heading = await screen.findByRole("heading", { name: "Page not found" });
  expect(document.activeElement).toBe(heading);
  expect(saysMissing()).toBe(true);
  expect(screen.getByRole("link", { name: "Go to my spools" }).getAttribute("href")).toBe("/filament/spools");
  expect(api.sent("GET", "/api/filament/spools")).toEqual([]);
});

test("a scan under ingress replaces the short address while keeping its query", async () => {
  const prefix = "/api/hassio_ingress/fixture";
  const { api } = await open("/filament/s/k7q2m?from=label", {}, { ingress: prefix });
  expect(location.pathname + location.search).toBe(`${prefix}/filament/spools/K7Q2M?from=label`);
  await waitFor(() => expect(api.sent("GET", `${prefix}/api/filament/spools/K7Q2M`)).toHaveLength(1));
  expect(api.sent("GET", "/api/filament/spools/K7Q2M")).toEqual([]);
});

test("a missing Supervisor session offers neither inventory nor local sign-in", async () => {
  const ingress = "/api/hassio_ingress/fixture";
  const { api, shown } = await open("/filament/places", {}, { ingress, access: "signed-out" });
  if (!(shown instanceof LitElement)) throw new Error("Expected the inventory element");
  await shown.updateComplete;
  expect(screen.queryAllByRole("link")).toHaveLength(0);
  expect(screen.queryAllByRole("heading")).toHaveLength(0);
  expect(api.sent("GET", `${ingress}/api/filament/places`)).toEqual([]);
});

test.each(["/library", "/", "/filament-guide"])(
  "a move to %s, another app's address, changes nothing",
  async (path) => {
    const { shown } = await open("/filament/places");
    const add = await screen.findByRole("button", { name: "Add a place" });
    window.history.pushState(null, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
    if (!(shown instanceof LitElement)) throw new Error("Expected the inventory element");
    shown.requestUpdate();
    await shown.updateComplete;
    expect(location.pathname).toBe(path);
    expect(screen.queryByRole("heading", { name: "Page not found" })).toBeNull();
    expect(screen.getByRole("button", { name: "Add a place" })).toBe(add);
  },
);
