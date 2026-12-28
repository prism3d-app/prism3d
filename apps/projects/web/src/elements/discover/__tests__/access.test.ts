import { afterEach, expect, test } from "bun:test";
import { screen, waitFor } from "@testing-library/dom";
import { cleanupProjectsFixture } from "../../../screen/__tests__/fixture";
import { click, first, mount, page, searchPath, settings, settingsPath, submit } from "./fixture";

afterEach(cleanupProjectsFixture);

test("Discover opens as its own destination without tabs and focuses its heading on arrival", async () => {
  const { tagged } = mount();
  tagged.arrived = true;
  const title = await screen.findByRole("heading", { name: "Discover", level: 1 });
  expect(document.activeElement).toBe(title);
  expect(screen.queryByRole("navigation", { name: "Library" })).toBeNull();
  await screen.findByRole("form", { name: "Discover search" });
});

test("a failed settings read can recover without submitting a search", async () => {
  const view = mount({ [`GET ${settingsPath}`]: { status: 503 } });
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("settings_unavailable");
  expect(screen.queryByRole("searchbox")).toBeNull();
  view.route(`GET ${settingsPath}`, { body: settings });
  click("Try again");
  await screen.findByRole("searchbox");
  expect(view.searches()).toEqual([]);
});

test("Discover preserves the return address when sign-in is required", async () => {
  const view = mount({}, null);
  const link = await screen.findByRole("link", { name: "Sign in" });
  expect(link.getAttribute("href")).toBe("/login?next=%2Fworkspace%2Fdiscover");
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(view.requests).toEqual([]);
});

test("a Discover permission failure in Supervisor ingress never offers local sign-in", async () => {
  const ingressPath = "/ingress/demo";
  const view = mount({ [`GET ${ingressPath}${settingsPath}`]: { status: 401 } }, undefined, ingressPath);
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("signed_out");
  expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
  expect(view.navigations).toEqual([]);
});

test.each([settingsPath, searchPath])(
  "a 401 returns to the requested Discover route after sign-in (%s)",
  async (path) => {
    const view = mount({ [`${path === settingsPath ? "GET" : "POST"} ${path}`]: { status: 401 } });
    if (path === searchPath) await submit("clip");
    expect((await screen.findByRole("alert")).dataset["error"]).toBe("signed_out");
    expect(view.navigations).toEqual(["/login?next=%2Fworkspace%2Fdiscover"]);
  },
);

test("a session replacement discards the draft, results and unfinished work", async () => {
  const view = mount();
  await submit("private query");
  await screen.findByRole("article", { name: first.title });
  const waiting = Promise.withResolvers<ReturnType<typeof page>>();
  const started = Promise.withResolvers<void>();
  view.route(`POST ${searchPath}`, () => {
    started.resolve();
    return waiting.promise;
  });
  await submit("unfinished search");
  await started.promise;
  view.runtime.setSession({ epoch: 2, access: { role: "admin", profile: "new-reader", version: 1 } });
  waiting.resolve(page([first]));
  await waitFor(() => expect(screen.getByRole<HTMLInputElement>("searchbox").value).toBe(""));
  await new Promise(requestAnimationFrame);
  expect(screen.queryByRole("article", { name: first.title })).toBeNull();
  expect(screen.queryByRole("region", { name: "Search results" })).toBeNull();
});

test("a parked Discover visit cannot show the previous profile’s results", async () => {
  const view = mount();
  await submit("private query");
  await screen.findByRole("article", { name: first.title });
  const parent = view.tagged.parentElement;
  if (!parent) throw new Error("Discover is not mounted");
  const canResume = view.tagged.parkForReference({ trigger: `discover-card:${first.url}`, top: 0 });
  expect(canResume?.()).toBe(true);
  view.tagged.remove();
  view.runtime.setSession({ epoch: 2, access: { role: "admin", profile: "new-reader", version: 1 } });
  expect(canResume?.()).toBe(false);
  parent.append(view.tagged);
  await waitFor(() => expect(screen.getByRole("searchbox")).toHaveProperty("value", ""));
  expect(screen.queryByRole("article", { name: first.title })).toBeNull();
  expect(view.searches()).toHaveLength(1);
});
