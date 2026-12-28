import { expect } from "@playwright/test";
import { test } from "./fixture";
import { categories } from "./settings-assertions";

const exact = { exact: true };

test("Filament accepts energy only on a dryer and temperature on both dryers and storage", async ({ host }) => {
  const { page } = host;
  await host.openSettings("devices");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("Find devices").click();
  await button("Bench meter").click();
  await button("Bench meter · Cumulative energy").click();
  await expect(button("Sunlu dryer")).toBeVisible();
  await expect(button("Dry storage shelf")).toHaveCount(0);
  await button("Cancel").click();
  await button("Add connection").click();
  await button("HomeKit").click();
  await page.getByLabel("Connection name").fill("Climate");
  await page.getByLabel("Device IPv4 address").fill("192.168.77.10");
  await page.getByLabel("Accessory port").fill("8100");
  await page.getByLabel("Eight-digit setup code").fill("01238888");
  await button("Pair").click();
  await button("Climate").click();
  await button("Find devices").click();
  await button("Climate · Temperature").click();
  await expect(button("Sunlu dryer")).toBeVisible();
  await expect(button("Dry storage shelf")).toBeVisible();
});

test("Devices pairs a direct shelf sensor into the owner without exposing power", async ({ host }) => {
  const { page } = host;
  await page.setViewportSize({ width: 390, height: 844 });
  await host.openSettings("devices");
  const choose = (name: string) => page.getByRole("button", { name, exact: true }).click();
  await choose("Add connection");
  await choose("HomeKit");
  await page.getByLabel("Connection name").fill("Shelf sensor");
  await page.getByLabel("Device IPv4 address").fill("192.168.77.9");
  await page.getByLabel("Accessory port").fill("8100");
  await page.getByLabel("Eight-digit setup code").fill("01238888");
  await choose("Pair");
  await choose("Shelf sensor");
  await choose("Find devices");
  await choose("Shelf sensor · Humidity");
  await choose("Dry storage shelf");
  await expect(categories(page).getByRole("link", { name: "Filament" })).toHaveAttribute("aria-current", "page");
  await expect(page.locator('[data-capability="power"]')).toHaveCount(0);
  await choose("Link reading");
  await choose("Done");
  await expect(page.getByRole("button", { name: "Dry storage shelf" })).toHaveAccessibleDescription(
    "Humidity · Shelf sensor · HomeKit · 39%",
  );
});

test("Devices under Supervisor does not ask for Core credentials and replaces only the selected power link", async ({
  host,
}) => {
  const { page } = host;
  await host.openSettings("devices");
  const choose = (name: string) => page.getByRole("button", { name, exact: true }).click();
  await choose("Add connection");
  await expect(page.getByRole("button", { name: "Tasmota" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Home Assistant" })).toHaveCount(0);
  await expect(page.getByLabel("Access token")).toHaveCount(0);
  await choose("Cancel");
  await choose("Sunlu dryer");
  await choose("Change source");
  await choose("Home Assistant");
  await choose("Home Assistant outlet · Power");
  await choose("Replace link");
  await choose("Done");
  await choose("Sunlu dryer");
  await choose("Remove link");
  await expect(page.locator('[data-capability="power"]')).toBeVisible();
  await choose("Cancel");
  await expect(page.getByRole("button", { name: "Remove link" })).toBeFocused();
  await choose("Done");
  await expect(page.getByRole("button", { name: "Sunlu dryer" })).toHaveAccessibleDescription(
    "Power · Home Assistant outlet · Home Assistant · 62 W",
  );
});

test("Settings mounts Filament's advertised contribution only on opening its category", async ({ host }) => {
  const { page } = host;
  await host.openSettings();
  const nav = categories(page);
  await expect(nav.getByRole("link")).toHaveText(["General", "Filament", "Storage"]);
  const contribution = page.locator("filament-settings");
  await expect(contribution).toHaveCount(0);
  await nav.getByRole("link", { name: "Filament", ...exact }).click();
  const clients = contribution.getByRole("heading", { name: "Filament API clients", ...exact });
  await expect(clients).toBeVisible();
  await nav.getByRole("link", { name: "General", ...exact }).click();
  await expect(clients).toBeHidden();
  await expect(contribution).toHaveCount(1);
});

test("an installed Filament contribution reports when its settings capabilities are unavailable", async ({ host }) => {
  const { page, prefix } = host;
  // Spoolman and invoice settings are absent in this fixture. Deny the one remaining capability.
  await page.route(`**${prefix}/contributions/api/filament/clients`, (route) => route.fulfill({ status: 404 }));
  await host.openSettings();
  const nav = categories(page);
  await nav.getByRole("link", { name: "Filament", ...exact }).click();
  await expect(page.getByRole("status")).toBeVisible();
  await expect(nav.getByRole("link")).toHaveText(["General", "Storage"]);
  await expect(page.locator("filament-settings")).toHaveCount(1);
});
