import { expect, type Page, test } from "@playwright/test";
import type { DesignSession } from "./fixtures/stand-in/web/src/elements/design/session";
import { publishedUrl } from "./release-document";
import { answerAccess, heldDesign, keepsRunning, restoreAccess, standIn } from "./running-session";
import { samePage } from "./same-page";
import { signIn } from "./sign-in";
import { installStandIn } from "./stand-in-app";

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page);
  await installStandIn(page);
  await page.goto("/help");
});

/** The page's own handle for the session the shell holds. */
const heldSession = (page: Page) =>
  page.evaluateHandle(async (runtimeModule) => {
    const { runtimeFor }: typeof import("../shared/web/src/runtime") = await import(runtimeModule);
    // The stand-in app is the only one that holds a session.
    return runtimeFor(document).openWork.sessions[0] as DesignSession;
  }, "@prism3d/shared/runtime");

test("a session keeps running through every section, and through one that cannot load", async ({ page }) => {
  const same = samePage(page);
  await page.route(await publishedUrl(page, "@prism3d/production/page"), (route) => route.abort());
  const app = standIn(page);
  const before = await app.start();
  await app.sidebar.getByRole("link", { name: "Production", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveAttribute("data-error", "publication_unavailable");
  await app.link.click();
  await app.expectSame(before);
  await page.goBack();
  await page.goForward();
  await app.expectSame(before);
  same();

  await page.unrouteAll({ behavior: "wait" });
  await installStandIn(page);
  await page.goto("/help");
  const all = await keepsRunning(page);
  expect(all.sections).toEqual(["Printers", "Filament", "Library", "Workspace", "Production", "Help", "Settings"]);
  same();
});

test("closing the session stops its worker and ignores a late result", async ({ page }) => {
  const app = standIn(page);
  const { worker } = await app.start();
  const session = await heldSession(page);
  const closed = worker.waitForEvent("close");
  await page.getByRole("button", { name: "Close design" }).click();
  await closed;
  expect(await app.held()).toEqual([]);
  const late = await session.evaluate((design) => {
    design.receive({ run: "late", beats: 1, working: true });
    return { working: design.working, snapshot: design.snapshot ?? null };
  });
  expect(late).toEqual({ working: false, snapshot: null });
  await expect(page.getByRole("button", { name: "Open design" })).toBeVisible();
});

test("a short failure to verify access hides the session, and a denial ends it", async ({ page }) => {
  const same = samePage(page);
  const app = standIn(page);
  const before = await app.start();
  await answerAccess(page, 503);
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(app.design).toBeHidden();
  expect(await app.held()).toEqual([heldDesign]);
  await restoreAccess(page);
  await app.expectSame(before);

  const closed = before.worker.waitForEvent("close");
  await answerAccess(page, 403);
  await closed;
  await expect(app.design).toHaveCount(0);
  expect(await app.held()).toEqual([]);
  await restoreAccess(page);
  await expect(page.getByRole("button", { name: "Open design" })).toBeVisible();
  same();
});

test("signing out ends the session before the next page answers", async ({ page }) => {
  const app = standIn(page);
  const { worker } = await app.start();
  await app.sidebar.getByRole("link", { name: "Help", exact: true }).click();
  const answer = Promise.withResolvers<void>();
  await page.route("**/logout", async (route) => {
    await answer.promise;
    await route.continue();
  });
  const closed = worker.waitForEvent("close");
  await page.getByRole("button", { name: "Sign out" }).click({ noWaitAfter: true });
  await closed;
  await expect(page).toHaveURL("/help");
  answer.resolve();
  await expect(app.sidebar.getByRole("button", { name: "Sign out" })).toHaveCount(0);
});

test("another profile starts without the previous one's session", async ({ page }) => {
  const app = standIn(page);
  const { worker } = await app.start();
  await app.sidebar.getByRole("link", { name: "Help", exact: true }).click();
  const closed = worker.waitForEvent("close");
  const reloaded = page.waitForEvent("load");
  await page.route("**/api/session/permissions", (route) =>
    route.fulfill({ json: { role: "member", profile: "another-profile", version: 1, printer_ids: null } }),
  );
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await Promise.all([closed, reloaded]);
  await app.link.click();
  await expect(page.getByRole("button", { name: "Open design" })).toBeVisible();
  expect(await app.held()).toEqual([]);
});
