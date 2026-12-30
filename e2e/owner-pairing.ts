import { type Browser, expect, type Page } from "@playwright/test";
import { expectLogin, holdsPasskeys, submitWithCode } from "./sign-in";

const approval = "/settings?view=approve-browser";
const permissions = "/api/session/permissions";
const inventory = "/filament/spools";

async function request(page: Page, purpose: "Sign in this time only" | "Add a passkey") {
  await page.goto(inventory);
  await page.getByRole("button", { name: "Approve from another browser" }).click();
  await page.getByRole("button", { name: purpose }).click();
  const output = page.locator("[data-pairing-code]");
  await expect(output).toBeVisible();
  const code = await output.textContent();
  if (!code) throw new Error("Missing matching code");
  return code;
}

async function verify(page: Page, profile: string, mode: "shared" | "personal") {
  await expect(page).toHaveURL(inventory);
  const response = await page.request.get(permissions);
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({ profile, role: "admin" });
  expect(response.headers()["x-prism3d-browser-mode"]).toBe(mode);
}

async function approve(page: Page) {
  await expect(page.getByRole("heading", { name: "Check before you approve" })).toBeVisible();
  await page.getByRole("button", { name: "Approve with your passkey" }).click();
  await expect(page.getByRole("heading", { name: "Approved", exact: true })).toBeVisible();
}

async function endSession(page: Page, phone = false) {
  if (phone) await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page).toHaveURL("/login?stay=1");
  await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();
}

async function shared(browser: Browser, baseURL: string, owner: Page, profile: string) {
  const context = await browser.newContext({ baseURL, viewport: { width: 1280, height: 900 } });
  try {
    const page = await context.newPage();
    const code = await request(page, "Sign in this time only");
    const qr = page.getByRole("link", { name: "Open the approval page on another browser" });
    await expect(qr.locator("svg path")).toBeAttached();
    const href = await qr.getAttribute("href");
    if (href !== `${baseURL}${approval}#pairing=${code}`) throw new Error("QR does not select the same local request");
    await owner.goto(href);
    await expect(owner.getByRole("heading", { name: "Check before you approve" })).toBeVisible();
    await expect(owner).toHaveURL(approval);
    expect((await page.request.get(permissions)).status()).toBe(401);
    await approve(owner);
    await verify(page, profile, "shared");
    const sessions = (await context.cookies()).filter(({ name }) => name === "prism3d_session");
    expect(sessions.map(({ expires }) => expires)).toEqual([-1]);
    await page.goto(approval);
    await expect(page.getByRole("alert")).toHaveAttribute("data-code", "personal_required");
  } finally {
    await context.close();
  }
}

async function personal(browser: Browser, baseURL: string, owner: Page, profile: string) {
  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  try {
    const page = await context.newPage();
    const authenticator = await holdsPasskeys(page);
    const code = await request(page, "Add a passkey");
    await owner.goto("/settings?view=your-sign-in");
    await owner.getByRole("link", { name: "Approve a browser" }).click();
    await submitWithCode(owner.getByRole("button", { name: "Continue" }), code);
    await approve(owner);
    expect((await page.request.get(permissions)).status()).toBe(401);
    await page.getByRole("button", { name: "Create a passkey" }).click();
    await verify(page, profile, "personal");
    const { cdp, authenticatorId } = authenticator;
    expect((await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials).toHaveLength(1);
    await endSession(page, true);
    await expectLogin(page, inventory);
    await page.getByRole("button", { name: "Sign in with a passkey" }).click();
    await verify(page, profile, "shared");
  } finally {
    await context.close();
  }
}

async function cancelled(browser: Browser, baseURL: string, owner: Page) {
  const context = await browser.newContext({ baseURL });
  try {
    const page = await context.newPage();
    const code = await request(page, "Sign in this time only");
    await owner.goto(approval);
    await submitWithCode(owner.getByRole("button", { name: "Continue" }), code);
    await expect(owner.getByRole("heading", { name: "Check before you approve" })).toBeVisible();
    await page.getByRole("button", { name: "Cancel request" }).click();
    await expect(page.getByRole("button", { name: "Approve from another browser" })).toBeVisible();
    await owner.getByRole("button", { name: "Approve with your passkey" }).click();
    await expect(owner.getByRole("alert")).toHaveAttribute("data-code", "ended");
    expect((await page.request.get(permissions)).status()).toBe(401);
  } finally {
    await context.close();
  }
}

async function revoked(browser: Browser, baseURL: string, owner: Page, profile: string) {
  const context = await browser.newContext({ baseURL });
  try {
    const page = await context.newPage();
    const { cdp, authenticatorId } = await holdsPasskeys(page);
    const code = await request(page, "Add a passkey");
    await owner.goto(approval);
    await submitWithCode(owner.getByRole("button", { name: "Continue" }), code);
    await approve(owner);
    const finish = page.getByRole("button", { name: "Create a passkey" });
    await expect(finish).toBeVisible();
    // The requester already saw approval. Keep the next poll pending so the
    // explicit completion path, not background status, observes revocation.
    const resume = Promise.withResolvers<void>();
    await page.route("**/login/pairing/status", async (route) => {
      await resume.promise;
      await route.abort();
    });
    try {
      await endSession(owner);
      const rejected = page.waitForResponse("**/login/pairing/options");
      await finish.click();
      expect((await rejected).status()).toBe(410);
      await expect(page.getByRole("alert")).toHaveAttribute("data-error", "approval-ended");
      expect((await page.request.get(permissions)).status()).toBe(401);
      expect((await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials).toHaveLength(0);
      await page.getByRole("button", { name: "Back to sign-in" }).click();
      await expect(page.getByRole("button", { name: "Approve from another browser" })).toBeEnabled();
    } finally {
      resume.resolve();
    }
    await expectLogin(owner, inventory);
    await owner.getByRole("checkbox", { name: "Remember this browser for 14 days" }).check();
    await owner.getByRole("button", { name: "Sign in with a passkey" }).click();
    await verify(owner, profile, "personal");
  } finally {
    await context.close();
  }
}

export async function browserPairing(browser: Browser, baseURL: string, owner: Page, profile: string) {
  const initial = await owner.request.get("/api/people?scope=self");
  expect(initial.status()).toBe(200);
  const [before] = (await initial.json()).people;
  await shared(browser, baseURL, owner, profile);
  const afterShared = await owner.request.get("/api/people?scope=self");
  expect((await afterShared.json()).people[0].passkeys.map(({ id }: { id: string }) => id)).toEqual(
    before.passkeys.map(({ id }: { id: string }) => id),
  );
  await personal(browser, baseURL, owner, profile);
  const afterPersonal = await owner.request.get("/api/people?scope=self");
  expect((await afterPersonal.json()).people[0].passkeys).toHaveLength(before.passkeys.length + 1);
  await cancelled(browser, baseURL, owner);
  await revoked(browser, baseURL, owner, profile);
}
