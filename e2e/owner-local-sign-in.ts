import { expect, type Locator, type Page } from "@playwright/test";
import { restrictToOwner } from "./owner-session";
import { expectLogin, expectUnauthorized, holdsPasskeys, submitWithCode } from "./sign-in";

const permissions = "/api/session/permissions";
const timing = "/api/session/browser";
const privateReads = [permissions, timing, "/api/filament/spools"];
const bookmark = "/filament/spools?from=saved%20link&view=stock";
const signIn = (page: Page) => page.getByRole("button", { name: "Sign in with a passkey" });
const inventory = (page: Page) => page.getByRole("region", { name: "Start your filament inventory" });

async function fits(page: Page, action: Locator) {
  await expect(action).toBeVisible();
  await action.scrollIntoViewIfNeeded();
  await expect(action).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

async function signedOut(page: Page) {
  await expectUnauthorized(page.request, privateReads);
  await expect(page.getByRole("navigation", { includeHidden: true })).toHaveCount(0);
  await expect(inventory(page)).toHaveCount(0);
  await fits(page, signIn(page));
  await expect(page.getByRole("textbox")).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name: "Remember this browser for 14 days" })).not.toBeChecked();
}

async function entryPoints(page: Page) {
  const invite = page.getByText("Have an invite code?", { exact: true });
  await invite.click();
  await expect(page.getByRole("textbox", { name: "Invite code" })).toBeVisible();
  await fits(page, page.getByRole("button", { name: "Join with a passkey" }));
  await invite.click();
  const device = page.getByText("Adding a device?", { exact: true });
  await device.click();
  await expect(page.getByRole("textbox", { name: "Device or recovery code" })).toBeVisible();
  await fits(page, page.getByRole("button", { name: "Add a passkey" }));
  await device.click();
}

async function admin(page: Page) {
  const reply = await page.request.get(permissions);
  expect(reply.status()).toBe(200);
  const access: { profile: string; role: string } = await reply.json();
  expect(access).toMatchObject({ role: "admin", profile: expect.any(String) });
  return access.profile;
}

async function register(page: Page, code: string) {
  await expectLogin(page, bookmark);
  await expect(page.getByText(new URL(page.url()).origin, { exact: true })).toBeVisible();
  const choices = await page.request.get("/api/sign-in");
  const offered = await choices.json();
  expect(offered).toMatchObject({ setup: true, passkeys: true, providers: [] });
  expect(offered.hosted).not.toBe(true);
  await holdsPasskeys(page);
  const name = page.getByRole("textbox", { name: "Your name" });
  await name.fill("Ada");
  const setup = page.getByRole("button", { name: "Set up with a passkey" });
  await fits(page, setup);
  // Keep the real options request pending while a second submit is attempted.
  const gate = Promise.withResolvers<void>();
  const options = "/login/passkey/join/options";
  let challenges = 0;
  await page.route(`**${options}`, async (route) => {
    challenges++;
    await gate.promise;
    await route.continue();
  });
  try {
    await submitWithCode(setup, code);
    await expect(setup).toBeDisabled();
    await name.press("Enter");
    await expectUnauthorized(page.request, privateReads);
  } finally {
    gate.resolve();
  }
  await expect(page).toHaveURL(bookmark);
  expect(challenges).toBe(1);
  await expect(inventory(page)).toBeVisible();
  return admin(page);
}

async function signOut(page: Page, phone: boolean) {
  if (phone) await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page).toHaveURL("/login?stay=1");
  await signedOut(page);
  await expect(page.getByRole("status")).toHaveAttribute("data-session", "signed-out");
}

async function returnAfterDeadline(page: Page, origin: string, profile: string) {
  // Accelerate only the browser warning. The Host tests use genuinely aged
  // records. Here a real sign-out ends authority before the browser rechecks.
  // Initial navigation and focus can each refresh timing. Keep the same
  // displayed deadline for every read until this shared visit ends.
  let deadline: string | undefined;
  await page.route(`**${timing}`, async (route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const session = await response.json();
    expect(session.mode).toBe("shared");
    const now = Date.parse(response.headers()["date"] ?? "");
    deadline ??= new Date(now + 90_000).toISOString();
    await route.fulfill({ response, json: { ...session, idle_deadline: deadline } });
  });
  await expectLogin(page, bookmark);
  await signIn(page).click();
  await expect(page).toHaveURL(bookmark);
  await expect(page.getByRole("heading", { name: "Still there?" })).toBeVisible();
  expect(await admin(page)).toBe(profile);
  await page.unroute(`**${timing}`);
  const ended = await page.request.post("/logout", { headers: { Origin: origin }, maxRedirects: 0 });
  expect(ended.status()).toBe(303);
  await page.clock.fastForward(91_000);
  await expect(page.getByRole("status")).toHaveAttribute("data-session", "session-ended");
  expect(new URL(page.url()).searchParams.get("next")).toBe(bookmark);
  await signedOut(page);
  await page.getByRole("checkbox", { name: "Remember this browser for 14 days" }).check();
  await signIn(page).click();
  await expect(page).toHaveURL(bookmark);
  await expect(inventory(page)).toBeVisible();
  expect(await admin(page)).toBe(profile);
}

/** Each owner run has one first Admin. Cover both layouts across the two fresh Host stores. */
export async function localFilamentSetup(page: Page, origin: string, code: string) {
  const phone = process.env["PRISM3D_E2E_ENGINE"] === "sqlite";
  await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1280, height: 900 });
  await restrictToOwner(page.context());
  await page.clock.install();
  const profile = await register(page, code);
  await signOut(page, phone);
  await entryPoints(page);
  await page.goto("/login?next=%2F%2Foutside.invalid%2F");
  // The Host falls back to the local document. Filament immediately replaces
  // its address with the remembered spool filters, so observe both stages.
  const fallback = page.waitForResponse(
    (response) => response.request().isNavigationRequest() && response.url() === new URL("/filament", origin).href,
  );
  await signIn(page).click();
  expect((await fallback).status()).toBe(200);
  await expect(inventory(page)).toBeVisible();
  await expect(page).toHaveURL("/filament/spools?from=saved+link&view=stock");
  expect(await admin(page)).toBe(profile);
  await signOut(page, phone);
  await returnAfterDeadline(page, origin, profile);
}
