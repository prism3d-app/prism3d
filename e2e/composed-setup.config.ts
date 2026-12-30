import { expect, type FullConfig, type Page } from "@playwright/test";
import { chromiumForSetup } from "./chromium-for-setup";
import { onlyAppOrigin } from "./help-network";
import { verifyFirstAdminSetup, verifyWorkshopDatabases } from "./owner-database";
import { expectEmptySlicer } from "./projects-release-storage";
import { required } from "./required";
import { expectUnauthorized, setUpWorkshop } from "./sign-in";

export const composedState = "PRISM3D_E2E_COMPOSED_STORAGE";

async function firstAdmin(page: Page, code: string) {
  await page.setViewportSize({ width: 390, height: 844 });
  const profile = await setUpWorkshop(page, code, async ({ cdp, authenticatorId }, makePasskey) => {
    verifyFirstAdminSetup("pending");
    await expect(makePasskey).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    // Decline user verification in Chromium, not in a replacement credentials API.
    await cdp.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: false });
    await makePasskey.click();
    const cancellation = page.getByRole("alert");
    await expect(cancellation).toHaveAttribute("data-error", "cancelled");
    await expect(cancellation).toBeVisible();
    await expect(makePasskey).toBeEnabled();
    verifyFirstAdminSetup("pending");
    await cdp.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: true });
  });
  verifyFirstAdminSetup("complete");
  return profile;
}

async function returnWithoutProvider(page: Page, profile: string) {
  await page.setViewportSize({ width: 1280, height: 800 });
  const checkLocal = await onlyAppOrigin(page);
  await page.getByRole("complementary").getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page).toHaveURL("/login?stay=1");
  await expectUnauthorized(page.request, ["/api/session/permissions"]);
  await page.getByRole("checkbox", { name: "Remember this browser for 14 days" }).check();
  const signedIn = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/login/passkey" && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  expect((await signedIn).status()).toBe(204);
  await expect(page.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();
  const access = await page.request.get("/api/session/permissions");
  expect(access.status()).toBe(200);
  expect(await access.json()).toMatchObject({ role: "admin", profile });
  checkLocal();
}

export default async function setupComposed(config: FullConfig) {
  const baseURL = required(config.projects[0]?.use.baseURL, "the composed sandbox URL");
  const code = required(process.env["PRISM3D_E2E_COMPOSED_SETUP_CODE"], "the composed sandbox setup code");
  const browser = await chromiumForSetup();
  try {
    const page = await browser.newPage({ baseURL });
    await expectUnauthorized(page.request, ["/api/printers", "/api/filament/spools", "/api/projects/library"]);
    const profile = await firstAdmin(page, code);
    await returnWithoutProvider(page, profile);
    await expectEmptySlicer(page);
    verifyWorkshopDatabases();
    // Reuse the local passkey session for handoffs. Provider return still runs in a clean context.
    // Keep the disposable session in the test processes, never on disk.
    process.env[composedState] = JSON.stringify(await page.context().storageState());
  } finally {
    await browser.close();
  }
  return () => {
    delete process.env[composedState];
  };
}
