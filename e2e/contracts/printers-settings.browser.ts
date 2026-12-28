import { expect } from "@playwright/test";
import { test } from "./fixture";
import { categories } from "./settings-assertions";

const exact = { exact: true };

for (const role of ["Power", "Cumulative energy"]) {
  test(`Printers accepts a separately reviewed ${role} measurement`, async ({ host }) => {
    const { page } = host;
    await host.openSettings("devices");
    const choose = (name: string) => page.getByRole("button", { name, exact: true }).click();
    await choose("Find devices");
    await choose("Bench meter");
    await choose(`Bench meter · ${role}`);
    await choose("Atlas");
    await expect(page.getByRole("button", { name: "Replace link" })).toBeVisible();
    await expect(page.locator('[data-capability="switch"]')).toHaveCount(0);
  });
}

test("Settings places Printers accounts in General and retains the Printers pane when overlays opens", async ({
  host,
}) => {
  const { page, prefix } = host;
  const path = `${prefix}/contributions/settings`;
  await host.openSettings();
  const nav = categories(page);
  await expect(nav.getByRole("link")).toHaveText(["General", "Printers", "Storage"]);
  const accounts = page.getByRole("region", { name: "Connected accounts", ...exact });
  await expect(accounts.getByRole("group", { name: "Prusa Connect", ...exact })).toBeVisible();

  const contribution = page.locator("printers-settings");
  await expect(contribution).toHaveCount(0);
  await nav.getByRole("link", { name: "Printers", ...exact }).click();
  const display = contribution.getByRole("heading", { name: "Fleet display", ...exact });
  await expect(display).toBeVisible();
  const pane = page.locator("printers-streaming-overlays");
  await expect(pane).toHaveCount(0);
  await contribution.getByRole("link", { name: "Open streaming overlays", ...exact }).click();
  await expect(page).toHaveURL(`${path}?category=printers&view=overlays`);
  await expect(pane.getByRole("heading", { name: "Streaming overlays", ...exact })).toBeVisible();
  await expect(contribution).toHaveCount(1);
  await expect(display).toBeHidden();
  await pane.getByRole("link", { name: "Printers", ...exact }).click();
  await expect(page).toHaveURL(`${path}?category=printers`);
  await expect(display).toBeVisible();
});
test("Devices preserves the exact printer during removal and requires a separate switch review", async ({ host }) => {
  const { page } = host;
  await host.openSettings("devices");
  const choose = (name: string) => page.getByRole("button", { name, exact: true }).click();
  await choose("Atlas");
  await choose("Remove link");
  await expect(page.locator('[data-capability="power"]')).toBeVisible();
  await expect(page.locator('[data-capability="energy"]')).toBeVisible();
  await choose("Cancel");
  await expect(page.getByRole("button", { name: "Remove link" })).toBeFocused();
  await choose("Done");
  await choose("Find devices");
  await choose("Workshop plug");
  await choose("Workshop plug · Switch");
  await choose("Atlas");
  await expect(page.locator('[data-capability="switch"]')).toBeVisible();
  await choose("Confirm link");
  await choose("Done");
  await choose("Atlas");
  await expect(page.locator('[data-capability="switch"]')).toHaveAttribute("data-state", "fresh");
});
