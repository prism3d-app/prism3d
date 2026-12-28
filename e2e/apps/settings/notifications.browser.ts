import { expect, type Page, test } from "@playwright/test";
import { button, fits } from "./capture";
import { openSettings } from "./fixture";

const path = "/api/settings/notifications";
const saved = {
  id: "id-preview",
  name: "Bench alerts",
  revision: "r1",
  provider: "ntfy",
  enabled: false,
  needs_relink: false,
};

async function enter(page: Page) {
  const unexpected = await openSettings(page, "admin", "notifications", "standalone-filament");
  const tab = page.getByRole("link", { name: "Notifications" });
  await tab.press("Enter");
  await expect(tab).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("link", { name: "Printer alerts" })).toHaveCount(0);
  return unexpected;
}

for (const width of [1356, 390]) {
  test(`keyboard setup keeps private inputs out of the URL and displays the refreshed disabled row at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const edits: unknown[] = [];
    await page.route(`**${path}`, (route) => {
      const request = route.request();
      if (request.method() === "GET") {
        return route.fulfill({ json: { source_revision: null, destinations: edits.length ? [saved] : [] } });
      }
      if (request.method() !== "PUT") return route.fallback();
      edits.push(request.postDataJSON());
      return route.fulfill({ status: 204 });
    });
    const unexpected = await enter(page);
    await button(page, "Add destination").press("Enter");
    await button(page, "ntfy").press("Enter");
    await expect(page.getByRole("region", { name: "Connect ntfy" })).toBeFocused();
    await page.keyboard.press("Tab");
    const name = page.getByLabel("Display name");
    await expect(name).toBeFocused();
    await name.fill(saved.name);
    await page.keyboard.press("Tab");
    const server = page.getByLabel("Server", { exact: true });
    await expect(server).toBeFocused();
    await server.fill("https://push.example/private");
    await page.keyboard.press("Enter");
    await expect(server).toHaveAttribute("aria-invalid", "true");
    await expect(server).toBeFocused();
    await server.fill("https://push.example");
    await page.getByLabel("Topic").fill("only-this-topic");
    const secret = page.getByLabel("Access token (optional)");
    await secret.fill("fictional");
    await expect(secret).toHaveAttribute("type", "password");
    await fits(page);
    await secret.press("Enter");
    const item = button(page, saved.name);
    await expect(item).toBeEnabled();
    await expect(page.getByRole("status")).toBeFocused();
    expect(edits).toEqual([
      {
        action: "add",
        name: saved.name,
        enabled: false,
        target: { provider: "ntfy", server: "https://push.example", topic: "only-this-topic", token: "fictional" },
      },
    ]);
    await expect(secret).toHaveCount(0);
    const state = await page.evaluate(() =>
      JSON.stringify([location.href, history.state, localStorage, sessionStorage]),
    );
    for (const value of ["fictional", "only-this-topic"]) expect(state).not.toContain(value); // allow-text-assert: exclude credentials
    await fits(page);
    const left = await page.getByRole("region", { name: "Notification destinations" }).boundingBox();
    const right = await page.getByRole("region", { name: "Alert settings" }).boundingBox();
    if (!left || !right) throw new Error("Missing cards");
    if (width === 390) expect(right.y).toBeGreaterThanOrEqual(left.y + left.height);
    else expect(right.x).toBeGreaterThanOrEqual(left.x + left.width);
    expect(unexpected).toEqual([]);
  });
}

test("Space opens confirmation, Escape returns focus, and a conflict never selects a replacement", async ({ page }) => {
  const edits: unknown[] = [];
  await page.route(`**${path}`, (route) => {
    const request = route.request();
    if (request.method() === "GET") {
      const current = edits.length ? { ...saved, id: "other", name: "Other" } : saved;
      return route.fulfill({ json: { source_revision: null, destinations: [current] } });
    }
    edits.push(request.postDataJSON());
    return route.fulfill({ status: 409, json: { code: "notification_destination_changed" } });
  });
  const unexpected = await enter(page);
  await button(page, saved.name).press("Enter");
  const toggle = page.getByRole("switch", { name: `Enable ${saved.name}` });
  await expect(toggle).not.toBeChecked();
  await toggle.press("Space");
  await button(page, "Cancel").press("Escape");
  await expect(toggle).toBeFocused();
  expect(edits).toEqual([]);
  await toggle.press("Space");
  await button(page, "Enable destination").press("Enter");
  await expect(page.getByRole("alert")).toHaveAttribute("data-code", "conflict");
  await expect(page.getByRole("alert")).toBeFocused();
  await expect(button(page, "Other")).toBeEnabled();
  expect(edits).toEqual([{ action: "enable", enabled: true, id: "id-preview", revision: "r1" }]);
  expect(unexpected).toEqual([]);
});

test("a Member bookmark has no privileged UI or destination request", async ({ page }) => {
  const unexpected = await openSettings(page, "member", "notifications");
  await page.goto("/settings?notifications#notifications");
  await expect(page.getByRole("status")).toHaveAttribute("data-code", "notifications_denied");
  await expect(page.getByRole("link", { name: "Notifications" })).toHaveCount(0);
  await expect(button(page, "Add destination")).toHaveCount(0);
  expect(unexpected).toEqual([]);
});

test("a phone under Supervisor separates Core failure from ingress identity and reloads the source", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const prefix = "/api/hassio_ingress/notifications-test";
  const unexpected: string[] = [];
  const edits: unknown[] = [];
  let available = false;
  await page.route("**/api/**", (route) => {
    unexpected.push(new URL(route.request().url()).pathname);
    return route.abort();
  });
  await page.route(`**${prefix}/settings?*`, (route) =>
    route.continue({ url: new URL("/settings", route.request().url()).href }),
  );
  await page.route(`**${prefix}/api/session/permissions`, (route) =>
    route.fulfill({ json: { role: "admin", profile: "supervised", version: 2 } }),
  );
  await page.route(`**${prefix}/api/settings/home-assistant/status`, (route) =>
    route.fulfill({ json: { state: available ? "connected" : "disconnected" } }),
  );
  await page.route(`**${prefix}${path}`, (route) => {
    const request = route.request();
    if (request.headers()["x-filament-if-profile"] !== "supervised") return route.fallback();
    if (request.method() === "GET") {
      return route.fulfill({ json: { source_revision: available ? "new" : "old", destinations: [saved] } });
    }
    if (request.method() !== "PUT") return route.fallback();
    edits.push(request.postDataJSON());
    return route.fulfill({ status: 204 });
  });
  await page.goto(`${prefix}/settings?notifications&standalone-filament#notifications`);
  await expect(page.getByRole("alert")).toHaveAttribute("data-code", "unavailable");
  await expect(button(page, saved.name)).toBeEnabled();
  await expect(page.getByRole("link", { name: "Storage warnings" })).toHaveAttribute(
    "href",
    `${prefix}/settings#storage`,
  );
  available = true;
  await button(page, "Reload").click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await button(page, "Add destination").click();
  await button(page, "Home Assistant").click();
  await page.getByLabel("Display name").fill("Home");
  await expect(page.locator('input[type="password"],input[type="url"]')).toHaveCount(0);
  await fits(page);
  await button(page, "Check and save").press("Enter");
  await expect(button(page, "Add destination")).toBeEnabled();
  expect(edits).toEqual([
    { action: "add", name: "Home", enabled: false, target: { provider: "home_assistant", source_revision: "new" } },
  ]);
  expect(unexpected).toEqual([]);
});

test("a refused save clears private inputs, dismisses editing and focuses recovery", async ({ page }) => {
  await page.route(`**${path}`, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: { source_revision: null, destinations: [saved] } })
      : route.fulfill({ status: 403, json: { error: "fictional" } }),
  );
  const unexpected = await enter(page);
  await button(page, "Add destination").click();
  await button(page, "ntfy").click();
  await page.getByLabel("Display name").fill("Other");
  await page.getByLabel("Topic").fill("test");
  const token = page.getByLabel("Access token (optional)");
  await token.fill("fictional");
  await token.press("Enter");
  await expect(page.getByRole("alert")).toHaveAttribute("data-code", "denied");
  await expect(page.getByRole("alert")).toBeFocused();
  await expect(token).toHaveCount(0);
  await expect(button(page, saved.name)).toHaveCount(0);
  await expect(button(page, "Check and save")).toHaveCount(0);
  expect(unexpected).toEqual([]);
});
