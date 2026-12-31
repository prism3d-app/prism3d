import { expect, type Page, test } from "@playwright/test";
import { signIn } from "./sign-in";

// Global setup creates Ada. Check the private roster entry, not just the shell around it.
const profile = 'article[aria-label="Ada"]';

async function openRoster(page: Page) {
  await signIn(page);
  await page.goto("/settings");
  await expect(page.locator(profile)).toBeVisible();
}

async function expectSignedOut(page: Page) {
  await expect(page).toHaveURL((url) => url.pathname === "/login");
  await expect(page.getByRole("link", { name: "Continue with Sandbox" })).toBeVisible();
  await expect(page.locator(profile)).toHaveCount(0);
}

test("Workshop sidebar sign-out ends the other tab's private view without focus or a timer", async ({
  page,
  context,
}) => {
  // Pause before loading the release so neither tab can fall back to a periodic check.
  await page.clock.install({ time: new Date("2026-01-01T12:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T12:01:00Z"));
  await openRoster(page);
  const other = await context.newPage();
  await other.goto("/help");
  const signOut = other.getByRole("complementary").getByRole("button", { name: "Sign out", exact: true });
  await expect(signOut).toBeVisible();
  await expect(page.locator(profile)).toBeVisible();
  const previous = await context.cookies();
  const logout = other.waitForResponse(
    (reply) => reply.url().endsWith("/logout") && reply.request().method() === "POST",
  );
  await signOut.click();
  expect((await logout).status()).toBe(204);
  await expect(other).toHaveURL("/login?stay=1");
  await expect(page.locator(profile)).toBeHidden();
  await expectSignedOut(page);
  // Restoring the original cookie must not restore the revoked session.
  await context.addCookies(previous);
  expect((await page.request.get("/api/session/permissions")).status()).toBe(401);
});

test("Slicer keeps a retry after failed sign-out and a sign-in link after interrupted navigation", async ({ page }) => {
  await signIn(page);
  await page.goto("/workspace/slicer");
  const signOut = page.getByRole("button", { name: "Sign out", exact: true });
  await page.route("**/logout", (route) => route.fulfill({ status: 503 }), { times: 1 });
  await signOut.click();
  await expect(page.getByRole("alert").and(page.locator("[data-sign-out-error]"))).toBeVisible();
  await expect(signOut).toBeEnabled();
  await expect(page).toHaveURL("/workspace/slicer");
  expect((await page.request.get("/api/session/permissions")).status()).toBe(200);

  // Cancel just the first navigation after revocation, not the later click.
  await page.evaluate(() => {
    const { navigation } = window as Window & { navigation?: EventTarget };
    if (!navigation) throw new Error("Chromium did not expose the Navigation API");
    navigation.addEventListener("navigate", (event) => event.preventDefault(), { once: true });
  });
  await signOut.click();
  const login = page.getByRole("main").getByRole("link", { name: "Sign in", exact: true });
  await expect(login).toBeVisible();
  await expect(page).toHaveURL("/workspace/slicer");
  await expect(signOut).toHaveCount(0);
  expect((await page.request.get("/api/session/permissions")).status()).toBe(401);
  await login.click();
  await expectSignedOut(page);
});

// Playwright disables Chromium's back/forward cache. Simulate the persisted lifecycle,
// not a history navigation that might just load a fresh, already guarded document.
function hideRoster(page: Page) {
  return page.evaluateHandle((selector) => {
    // Look up the row again each frame in case the app remounts it during verification.
    const visible = () =>
      Array.from(document.querySelectorAll(selector)).some((row) => row.checkVisibility({ visibilityProperty: true }));
    const before = visible();
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    const atHide = visible();
    let exposed = false;
    let frame = requestAnimationFrame(sample);
    function sample() {
      exposed ||= visible();
      frame = requestAnimationFrame(sample);
    }
    return {
      before,
      atHide,
      restore() {
        window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
        return visible();
      },
      async finish() {
        // Allow a paint even when the real permissions response was ready immediately.
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        cancelAnimationFrame(frame);
        return exposed || visible();
      },
    };
  }, profile);
}

async function restoreRoster(page: Page, expectedStatus: 200 | 401) {
  const roster = await hideRoster(page);
  expect(await roster.evaluate(({ before, atHide }) => ({ before, atHide }))).toEqual({ before: true, atHide: false });
  if (expectedStatus === 401) await page.context().clearCookies();

  const pending = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  await page.route("/api/session/permissions", async (route) => {
    const response = await route.fetch({ maxRedirects: 0 });
    pending.resolve(response.status());
    await release.promise;
    await route.fulfill({ response });
  });
  try {
    expect(await roster.evaluate((probe) => probe.restore())).toBe(false);
    expect(await pending.promise).toBe(expectedStatus);
    await expect(page).toHaveURL("/settings");
    expect(await roster.evaluate((probe) => probe.finish())).toBe(false);
  } finally {
    release.resolve();
  }
}

test("a persisted Workshop page hides the roster until permissions succeed, then restores it", async ({ page }) => {
  await openRoster(page);
  await restoreRoster(page, 200);
  await expect(page.locator(profile)).toBeVisible();
  await expect(page).toHaveURL("/settings");
});

test("a persisted Workshop page hides the roster until permissions deny access, then shows login", async ({ page }) => {
  await openRoster(page);
  await restoreRoster(page, 401);
  await expectSignedOut(page);
});
