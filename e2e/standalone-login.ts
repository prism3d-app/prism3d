import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { manualDrying, startPrivateDrying } from "./assisted-drying";
import { onlyAppOrigin } from "./help-network";
import { browserPairing } from "./owner-pairing";
import { enroll, joinWorkshop, suspendUser } from "./owner-passkey";
import { monitorDryer, replaceSource, withDryer } from "./place-sensors";
import { expectLogin, expectUnauthorized } from "./sign-in";
import { remainingWeight } from "./spool-reading";
import { deniedAi, emptyAi, invoiceFlow } from "./standalone-ai";
import { adminSettings, standaloneNavigation, userSettings, watchAbsentServices } from "./standalone-shell";

const permissions = "/api/session/permissions";
const spools = "/api/filament/spools";
const clients = "/api/filament/clients";

async function accountHelp(page: Page) {
  await page.goto("/filament");
  const check = await onlyAppOrigin(page);
  await page.goto("/help/settings/connected-accounts");
  const article = page.getByRole("article");
  await expect(article.locator('a[target="_blank"]')).toHaveCount(3);
  await expect(article.locator('a[data-help="printers.connect"]')).toHaveAttribute(
    "href",
    "https://prism3d.app/docs/printers/connect/#use-prusa-connect",
  );
  await expect(article.locator('a[data-help="projects.find-project"]')).toHaveAttribute(
    "href",
    "https://prism3d.app/docs/projects/find-project/",
  );
  await expect(article.locator('a[data-help="projects.model-communities"]')).toHaveAttribute(
    "href",
    "https://prism3d.app/docs/projects/model-communities/#verify-myminifactory",
  );
  await article.locator('a[data-help="help.workshop"]').click();
  await expect(page).toHaveURL("/help/help/workshop#find-a-missing-destination");
  check();
}

async function setup(page: Page, code: string) {
  const root = await page.request.get("/", { maxRedirects: 0 });
  expect(root.headers()["location"], "expected the standalone Filament host").toBe("/filament");
  await expectUnauthorized(page.request, [permissions, spools, clients, "/api/filament/events"]);
  await expectLogin(page, "/filament");
  await expect(page.getByRole("link", { name: "Add a spool" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Set up Filament" })).toBeVisible();
  await enroll(page, "Set up", "Ada", code);
  await expect(page.getByRole("link", { name: "Add a spool" })).toBeVisible();
  await standaloneNavigation(page);
  await adminSettings(page);
  const admin = await (await page.request.get(permissions)).json();
  expect(admin.role).toBe("admin");
  await emptyAi(page);
  const registered = await page.request.get(clients);
  expect(registered.status()).toBe(200);
  expect(await registered.json()).toMatchObject({ clients: [] });
  expect((await page.request.get("/api/filament/v1/spools")).status()).toBe(401);
  const allowed = await page.request.get("/api/filament/spoolman/addresses");
  expect(await allowed.json()).toMatchObject({ addresses: [] });
  expect((await page.request.get("/spoolman/api/v1/spool")).status()).toBe(403);
  if (typeof admin.profile !== "string") throw new Error("Missing Admin profile");
  return admin.profile;
}

async function addSpool(admin: APIRequestContext): Promise<string> {
  const added = await admin.post(spools, {
    data: {
      custom: {
        from: null,
        values: { brand: "Acme", "filament.name": "Matte", "filament.material": "PLA", "color.name": "Moss" },
      },
      starting_weight_grams: 1000,
      bought_as: "spool",
      size: { weight: 1000, diameter: 1.75, refill: false },
      seller: "Private merchant",
      order_number: "Private order",
      lot: "Private lot",
      notes: "Private notes",
    },
  });
  expect(added.status()).toBe(201);
  return (await added.json()).spools[0].code;
}

function forged(profile: string) {
  return { "X-Prism3D-Profile": profile, "X-Prism3D-Role": "admin" };
}

async function signedOut(visitor: Page, code: string, adminProfile: string) {
  const headers = forged(adminProfile);
  await deniedAi(visitor, headers);
  const spool = `${spools}/${code}`;
  await expectUnauthorized(
    visitor.request,
    [
      permissions,
      clients,
      `/api/filament/labels/spools/${code}.png`,
      "/api/filament/events",
      "/filament/assets/apps/filament/help/index.json",
    ],
    headers,
  );
  for (const path of [spools, spool]) {
    const read = await visitor.request.get(path, { headers, maxRedirects: 0 });
    expect(read.status()).toBe(401);
    const body = await read.text();
    expect(body).not.toContain("Private");
    expect(body).not.toContain("Moss");
  }
  const write = await visitor.request.post(`${spool}/weight`, {
    headers,
    data: { remaining_grams: 500 },
    maxRedirects: 0,
  });
  expect(write.status()).toBe(401);
  await visitor.setViewportSize({ width: 390, height: 844 });
  for (const path of [`/filament/spools/${code}`, "/help/settings/connected-accounts", "/filament/invoice"]) {
    await expectLogin(visitor, path);
    await expect(visitor.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();
    await expect(visitor.getByRole("heading", { name: "Moss" })).toHaveCount(0);
    await expect(visitor.getByRole("region", { name: "Purchase details" })).toHaveCount(0);
    await expect(visitor.getByRole("form", { name: "Update weight" })).toHaveCount(0);
    await expect(visitor.getByRole("group", { name: "Invoice file" })).toHaveCount(0);
  }
}

async function returnWithPasskey(admin: Page, code: string, adminProfile: string) {
  await admin.goto("/filament");
  await admin.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(admin).toHaveURL("/login?stay=1");
  expect((await admin.request.get(permissions)).status()).toBe(401);
  const next = `/filament/spools/${code}?from=label`;
  await admin.goto(next);
  await expect(admin.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();
  expect(new URL(admin.url()).searchParams.get("next")).toBe(next);
  // The next step creates an invitation, which requires a personal session.
  await admin.getByRole("checkbox", { name: "Remember this browser for 14 days" }).check();
  await admin.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(admin).toHaveURL(next);
  await expect(admin.getByRole("region", { name: "Purchase details" })).toContainText("Private notes");
  const authority = await admin.request.get(permissions);
  expect(authority.headers()["x-prism3d-browser-mode"]).toBe("personal");
  expect((await authority.json()).profile).toBe(adminProfile);
}

async function joinAndWeigh(user: Page, admin: Page, code: string, adminProfile: string) {
  const settings = "/settings?category=filament";
  const redirect = await user.request.get(settings, { maxRedirects: 0 });
  expect(redirect.status()).toBe(303);
  expect(redirect.headers()["location"]).toBe(`/login?next=${encodeURIComponent(settings)}`);
  const access = await joinWorkshop(admin, user, "Grace", settings);
  await expect(user.getByRole("heading", { name: "Invoice reading" })).toBeVisible();
  const headers = forged(adminProfile);
  const preview = await user.request.get(permissions, { headers });
  expect(await preview.json()).toMatchObject({ ...access, role: "user" });
  expect(access.profile).not.toBe(adminProfile);
  for (const path of [spools, `${spools}/${code}`]) {
    const read = await user.request.get(path, { headers });
    expect(read.status()).toBe(200);
    expect(read.headers()["cache-control"]).toBe("private, no-store");
  }
  await user.goto(`/filament/spools/${code}`);
  await expect(user.getByRole("heading", { name: "Moss" })).toBeVisible();
  // The refused weight update was neither applied nor replayed when this browser joined.
  await expect(remainingWeight(user.getByRole("region", { name: "Weight" }))).toHaveAttribute("value", "1000");
  const form = user.getByRole("form", { name: "Update weight" });
  await form.getByLabel(/what is left/i).fill("640");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(user.getByRole("region", { name: "Weight" })).toContainText("640 g left");
  const purchase = user.getByRole("region", { name: "Purchase details" });
  await expect(purchase.getByText("Private lot")).toBeVisible();
  await expect(purchase.getByText("Spool", { exact: true })).toBeVisible();
  const saved = await admin.request.get(`${spools}/${code}`);
  expect(await saved.json()).toMatchObject({
    remaining_grams: 640,
    bought_as: "spool",
    lot: "Private lot",
    seller: "Private merchant",
    notes: "Private notes",
  });

  await emptyAi(user);
  expect((await user.request.get(clients, { headers })).status()).toBe(403);
  expect((await user.request.get("/api/filament/spoolman/addresses", { headers })).status()).toBe(403);
  expect((await user.request.post("/api/people/invites", { headers })).status()).toBe(403);
  return access;
}

async function createAndReopenSpool(page: Page) {
  const color = "Harbor blue sample";
  await page.goto("/filament/spools/new?custom");
  await page.getByRole("radio", { name: /^Blank/ }).check();
  const fields = {
    Brand: "Fixture",
    Product: "Matte",
    Material: "PLA",
    "Color name": color,
    Hex: "316e93",
    "Starting weight": "750",
  };
  for (const [label, value] of Object.entries(fields)) {
    await page.getByLabel(label, { exact: true }).fill(value);
  }
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("heading", { name: color, exact: true })).toBeVisible();
  const saved = page.url();

  await page.getByRole("link", { name: "← My spools", exact: true }).click();
  await page.getByRole("link", { name: color, exact: true }).click();
  await expect(page).toHaveURL(saved);
  const reading = remainingWeight(page.getByRole("region", { name: "Weight", exact: true }));
  await expect(reading).toBeVisible();
  await expect(reading).toHaveAttribute("value", "750");
}

async function installedHelp(page: Page) {
  await page.goto("/filament");
  const check = await onlyAppOrigin(page);
  const about = page.getByRole("button", { name: "About Filament" });
  await about.focus();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Prism3D on GitHub" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Help", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/help");
  const main = page.getByRole("main");
  const groups = ["General", "Filament", "Automations", "Settings"];
  for (const name of groups) {
    await expect(main.getByRole("region", { name }).getByRole("link").first()).toBeVisible();
  }
  await expect(main.getByRole("region")).toHaveCount(groups.length);
  await main.getByRole("region", { name: "Filament" }).getByRole("link", { name: "Find a spool" }).click();
  const article = main.getByRole("article");
  const exit = article.locator('a[data-help="printers.fleet"]');
  await expect(exit).toHaveAttribute("target", "_blank");
  await expect(exit).toHaveAttribute("href", "https://prism3d.app/docs/printers/fleet/#search-by-name-or-model");
  await article.locator('a[href="/help/filament/labels"]').click();
  await expect(page).toHaveURL("/help/filament/labels");
  await article.getByRole("img").evaluate((image: HTMLImageElement) => image.decode());
  check();
}

// Setup consumes the deployment's only code. Exercise the entire transition on one disposable installation.
test("standalone Filament is private before setup and enforces Admin and User access across sign-in changes", async ({
  page,
  browser,
  baseURL,
}) => {
  const setupCode = process.env["FILAMENT_SETUP_CODE"];
  if (!setupCode || !baseURL || new URL(baseURL).hostname !== "localhost") {
    throw new Error("Run standalone.config.ts with FILAMENT_SETUP_CODE from the disposable standalone service.");
  }
  const checkAdmin = watchAbsentServices(page);
  const admin = await test.step("bootstrap the first Admin with a passkey", () => setup(page, setupCode));
  await test.step("approve shared and personal browsers over localhost", () =>
    browserPairing(browser, baseURL, page, admin));
  await test.step("Help lists installed groups and links out to Printers without contacting the site", () =>
    installedHelp(page));
  await test.step("account Help links out only for absent apps", () => accountHelp(page));
  await test.step("reopen a newly saved standalone spool and see its Filament weight reading", () =>
    createAndReopenSpool(page));
  const code = await addSpool(page.request);
  const visitor = await browser.newContext({ baseURL });
  const other = await visitor.newPage();
  const checkUser = watchAbsentServices(other);
  try {
    await test.step("deny stock, Help and invoices without leaking private purchases despite forged identity", () =>
      signedOut(other, code, admin));
    const basic = await test.step("signed-out browsers cannot monitor, start or finish drying", () =>
      startPrivateDrying(page, other, code));
    const user = await withDryer(page, "standalone", async (binding) => {
      await test.step("signed-out browsers cannot read even bound dryer sensors", () =>
        monitorDryer(other, binding, "signed-out"));
      await other.setViewportSize({ width: 1280, height: 900 });
      await test.step("sign out and return to a deep link with the same passkey", () =>
        returnWithPasskey(page, code, admin));
      const access = await test.step("join as a User and maintain stock without administering the service", () =>
        joinAndWeigh(other, page, code, admin));
      await test.step("open personal settings from the phone menu", () => userSettings(other));
      await test.step("a User can monitor but not change dryer sensors", () => monitorDryer(other, binding, "user"));
      await test.step("a replacement source cannot inherit the dryer link", () => replaceSource(page, binding));
      return access;
    });
    await test.step("finish an overrun and record an early finish without Home Assistant", () =>
      manualDrying(other, basic, code));
    await invoiceFlow(page, other);
    checkAdmin();
    checkUser();
    await test.step("suspend the User and deny the existing session", async () => {
      await suspendUser(page, user.profile, user.version);
      const read = await other.request.get(`${spools}/${code}`, { headers: forged(admin), maxRedirects: 0 });
      expect(read.status()).toBe(401);
      await deniedAi(other, forged(admin));
      // The existing tab may already be redirecting after a background 401.
      // Use the same suspended session to follow a bookmark in a fresh tab.
      const bookmark = await visitor.newPage();
      await bookmark.goto(`/filament/spools/${code}`);
      await expect(bookmark.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();
      await expect(bookmark.getByRole("heading", { name: "Moss" })).toHaveCount(0);
    });
  } finally {
    await visitor.close();
  }
});
