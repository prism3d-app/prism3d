import { expect, type Page, test } from "@playwright/test";
import { openSettings } from "./fixture";

const deviceTab = (page: Page) => page.getByRole("link", { name: "Devices", exact: true });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function select(page: Page, ...names: string[]) {
  for (const name of names) await button(page, name).click();
}

async function empty(page: Page) {
  let saved = false;
  await page.route("**/api/filament/trusted-proxies", (route) => route.fulfill({ json: { proxies: [] } }));
  await page.route("**/api/filament/tailscale", (route) => route.fulfill({ json: { connection: null } }));
  await page.route("**/api/settings/home-assistant", async (route) => {
    const request = route.request();
    if (request.method() === "PUT") {
      expect(request.postDataJSON()).toEqual({ url: "https://core.example", token: "synthetic", create_only: true });
      saved = true;
    }
    return route.fulfill({
      json: saved
        ? { url: "https://core.example", token_saved: true, revision: "configured" }
        : { url: null, token_saved: false },
    });
  });
  const unexpected = await openSettings(page, "admin", "devices", "empty", "filament=stand-in");
  await deviceTab(page).click();
  await select(page, "Add connection");
  return unexpected;
}

for (const mode of ["direct", "core"] as const) {
  test(`${mode} setup binds a reviewed Sunlu meter without returning secrets or authorizing a switch`, async ({
    page,
  }) => {
    const unexpected = await empty(page);
    if (mode === "direct") {
      await select(page, "Tasmota");
      await page.getByLabel("Connection name").fill("Bench meter");
      await page.getByLabel("Device IPv4 address").fill("192.168.77.5");
      await page.getByLabel("Verified MAC address").fill("02:00:00:00:00:01");
      await page.getByLabel("Web password").fill("synthetic");
    } else {
      await select(page, "Home Assistant");
      await page.getByLabel("Home Assistant URL").fill("https://core.example");
      await page.getByLabel("Access token").fill("synthetic");
    }
    const name = mode === "direct" ? "Bench meter" : "Home Assistant";
    const label = mode === "direct" ? name : "Home Assistant outlet";
    await select(page, "Test and save", "Find devices", name);
    await expect(button(page, `${label} · Power`)).toBeVisible();
    await expect(button(page, `${label} · Switch`)).toHaveCount(0);
    await expect(page.getByText("synthetic")).toHaveCount(0);
    await select(page, `${label} · Power`, "Sunlu dryer", "Link reading", "Done");
    await expect(button(page, "Sunlu dryer")).toHaveAccessibleDescription(
      `Power · ${label} · ${mode === "direct" ? "Tasmota" : "Home Assistant"} · 62 W`,
    );
    expect(unexpected).toEqual([]);
  });
}

test("a phone pairs HomeKit humidity to Dry storage shelf and the keyboard returns to its exact removal trigger", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await empty(page);
  await select(page, "HomeKit");
  await page.getByLabel("Connection name").fill("Shelf sensor");
  await page.getByLabel("Device IPv4 address").fill("192.168.77.9");
  await page.getByLabel("Accessory port").fill("8100");
  await page.getByLabel("Eight-digit setup code").fill("01238888");
  await select(page, "Pair", "Shelf sensor", "Find devices", "Shelf sensor · Humidity", "Dry storage shelf");
  await expect(page.locator('[data-capability="humidity"]')).toBeVisible();
  await select(page, "Link reading", "Done", "Dry storage shelf");
  await button(page, "Remove link").focus();
  await page.keyboard.press("Enter");
  await expect(button(page, "Cancel")).toBeVisible();
  await expect(page.locator('[data-capability="humidity"]')).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(button(page, "Remove link")).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await select(page, "Remove link", "Remove link", "Done");
  await expect(button(page, "Dry storage shelf")).toHaveCount(0);
});

test("conflicting pairing stops without retrying; another connection can be chosen", async ({ page }) => {
  await openSettings(page, "admin", "devices", "conflict");
  await deviceTab(page).click();
  await select(page, "Add connection", "Matter");
  await page.getByLabel("Connection name").fill("New plug");
  await page.getByLabel("Endpoint").fill("12");
  await page.getByLabel("Manual pairing code").fill("01234567890");
  await select(page, "Pair");
  await expect(page.getByRole("alert")).toHaveAttribute("data-code", "conflict");
  await select(page, "Reload", "Add connection", "MQTT");
  await expect(page.getByLabel("Availability topic")).toBeVisible();
  await expect(page.getByLabel("Manual pairing code")).toHaveCount(0);
});

test("Back exits the owner assignment and restores the Devices overview", async ({ page }) => {
  await openSettings(page, "admin", "devices", "filament=stand-in");
  await deviceTab(page).click();
  await select(page, "Sunlu dryer");
  await expect(button(page, "Remove link")).toBeVisible();
  await page.goBack();
  await expect(deviceTab(page)).toHaveAttribute("aria-current", "page");
  await expect(button(page, "Add connection")).toBeVisible();
  await expect(button(page, "Remove link")).toHaveCount(0);
});

test("a stale rebind cannot substitute the Home Assistant outlet for a direct source", async ({ page }) => {
  await openSettings(page, "admin", "devices", "filament=stand-in", "changed");
  await deviceTab(page).click();
  await select(page, "Sunlu dryer", "Change source", "Home Assistant", "Home Assistant outlet · Power", "Replace link");
  await expect(page.getByRole("alert")).toHaveAttribute("data-code", "changed");
  await select(page, "Reload links");
  await expect(button(page, "Sunlu dryer")).toHaveAccessibleDescription("Power · Bench meter · Tasmota · 62 W");
});

for (const [destination, capabilities] of [
  ["Sunlu dryer", ["power"]],
  ["Spool shelf", ["temperature", "humidity"]],
] as const) {
  test(`phone Cancel returns to the exact ${destination} removal trigger`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openSettings(page, "admin", "devices", "filament=stand-in");
    await deviceTab(page).click();
    await select(page, destination, "Remove link");
    for (const role of capabilities) await expect(page.locator(`[data-capability="${role}"]`)).toBeVisible();
    await select(page, "Cancel");
    await expect(button(page, "Remove link")).toBeFocused();
    await expect(page.getByRole("heading", { name: destination })).toBeVisible();
    for (const role of capabilities) await expect(page.locator(`[data-capability="${role}"]`)).toBeVisible();
  });
}

test("unregistered and non-Admin visits cannot open device setup", async ({ page }) => {
  await openSettings(page, "admin");
  await expect(deviceTab(page)).toHaveCount(0);
  await openSettings(page, "member", "devices");
  await expect(deviceTab(page)).toHaveCount(0);
});

test("losing access during discovery removes the source list", async ({ page }) => {
  await openSettings(page, "admin", "devices", "denied");
  await deviceTab(page).click();
  await select(page, "Find devices", "Bench meter");
  await expect(page.getByRole("alert")).toHaveAttribute("data-code", "denied");
  await expect(button(page, "Bench meter")).toHaveCount(0);
});
