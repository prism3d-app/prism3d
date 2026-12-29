import { expect, type Page } from "@playwright/test";
import { test } from "./owner-session";
import { invoiceApi, nozzleName, openInvoiceReview, openOrders, seedInvoicePart } from "./printer-parts-invoice-flow";
import { partCounts } from "./printers-parts-flow";

const order = "us-standalone-parts-fixture";
const grease = "Lubricant Grease 3-pack";

async function waitForWrite(page: Page, path: string, button: string) {
  const saved = page.waitForResponse(
    (response) => new URL(response.url()).pathname === path && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: button, exact: true }).click();
  return saved;
}

test("standalone Printers recognizes an exact part and receives only the quantities that arrived", async ({ page }) => {
  const nozzle = await seedInvoicePart(page);
  await openInvoiceReview(page, order);
  const matched = page.getByRole("article", { name: "Hardened Steel Nozzle", exact: true });
  await expect(matched.getByRole("button", { name: "Change match" })).toBeVisible();
  const pack = page.getByRole("article", { name: grease, exact: true });
  await pack.getByRole("button", { name: "Choose item" }).click();
  await pack.getByRole("combobox", { name: "Inventory item" }).selectOption({ label: "Create new item" });
  await pack.getByLabel("New item name").fill("Grease tube");
  await pack.getByLabel("Count to add").fill("6");
  await expect(page.getByRole("heading", { name: "Not added here" })).toBeVisible();
  expect(await partCounts(page, nozzle)).toMatchObject({ on_hand: 2 });

  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Have the parts arrived?" })).toBeVisible();
  await page.getByRole("button", { name: "Some arrived" }).click();
  await fillNozzleArrival(page);
  expect((await waitForWrite(page, `${invoiceApi}/confirm`, "Confirm purchase")).ok()).toBe(true);
  await expect(page.getByRole("heading", { name: "Parts & supplies", level: 1 })).toBeVisible();
  expect(await partCounts(page, nozzle)).toMatchObject({ on_hand: 3 });
  const pending = (await openOrders(page)).find(({ order_number }) => order_number === order);
  expect(pending?.lines).toEqual([
    expect.objectContaining({ item_id: nozzle, ordered: 3, received: 1 }),
    expect.objectContaining({ ordered: 6, received: 0 }),
  ]);

  await openInvoiceReview(page, order);
  await page.getByRole("button", { name: "Don't add again" }).click();
  expect(await partCounts(page, nozzle)).toMatchObject({ on_hand: 3 });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: /On order/ }).click();
  await expect(page.getByRole("heading", { name: "On order", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Receive parts", exact: true }).click();
  await fillNozzleArrival(page);
  if (!pending) throw new Error("The confirmed fixture order is not on order");
  expect((await waitForWrite(page, `${invoiceApi}/orders/${pending.id}/receive`, "Save receipt")).status()).toBe(204);
  await expect(page.getByRole("heading", { name: "On order", exact: true })).toBeVisible();
  expect(await partCounts(page, nozzle)).toMatchObject({ on_hand: 4 });
  expect((await openOrders(page)).find(({ id }) => id === pending.id)?.lines).toEqual([
    expect.objectContaining({ item_id: nozzle, ordered: 3, received: 2 }),
    expect.objectContaining({ ordered: 6, received: 0 }),
  ]);
});

async function fillNozzleArrival(page: Page) {
  await page.getByRole("listitem", { name: nozzleName }).getByLabel("Arrived now", { exact: true }).fill("1");
}
