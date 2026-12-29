import { expect, type Page } from "@playwright/test";

const inventory = "/printers/parts";

export async function addSpare(page: Page, name: string) {
  await page.goto(inventory);
  await page.getByRole("button", { name: "Add item" }).click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel("On hand", { exact: true }).fill("2");
  await page.getByLabel("Shelf or bin (optional)", { exact: true }).fill("Bin C");
  await page.getByLabel("Reorder at (optional)", { exact: true }).fill("1");
  const saved = page.waitForResponse(
    (response) => new URL(response.url()).pathname === `/api${inventory}` && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Add item" }).click();
  expect((await saved).status()).toBe(201);
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
}

export async function openSpare(page: Page, name: string) {
  await page.goto(inventory);
  await spareRow(page, name).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
}

export function spareRow(page: Page, name: string) {
  return page
    .getByRole("region", { name: "Inventory" })
    .getByRole("button")
    .filter({ has: page.getByText(name, { exact: true }) });
}
