import { expect, type Page } from "@playwright/test";

const inventory = "/printers/parts";
const partsApi = "/api/printers/parts";
export const suppliesApi = "/api/printers/supplies";

/** A printer fixture with fitted stock must release its parts before deletion. */
export async function moveFittedPartsToHolding(page: Page, printer: string) {
  const listed = await page.request.get(partsApi);
  expect(listed.status()).toBe(200);
  const parts = (await listed.json()) as {
    id: string;
    revision: number;
    place: { kind: string; printer_id?: string };
  }[];
  for (const { id, revision, place } of parts) {
    if (place.kind !== "printer" || place.printer_id !== printer) continue;
    const moved = await page.request.post(`${partsApi}/${id}/moves`, {
      data: { revision, destination: { kind: "holding" } },
    });
    expect(moved.status()).toBe(204);
  }
}

export async function openSupplies(page: Page) {
  await page.goto(inventory);
  await page.getByRole("button", { name: "Supplies", exact: true }).click();
}

export async function addSpare(page: Page, name: string) {
  await openSupplies(page);
  await page.getByRole("button", { name: "Add item" }).click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel("On hand", { exact: true }).fill("2");
  await page.getByLabel("Shelf or bin (optional)", { exact: true }).fill("Bin C");
  await page.getByLabel("Reorder at (optional)", { exact: true }).fill("1");
  const saved = page.waitForResponse(
    (response) => new URL(response.url()).pathname === suppliesApi && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Add item" }).click();
  const response = await saved;
  expect(response.status()).toBe(201);
  const { id } = (await response.json()) as { id: unknown };
  if (typeof id !== "string") throw new Error("The saved spare did not return its ID");
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  return id;
}

export async function openSpare(page: Page, name: string) {
  await openSupplies(page);
  await spareRow(page, name).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
}

export async function partCounts(page: Page, id: string) {
  const stock = await page.request.get(`${suppliesApi}/${id}`);
  expect(stock.status()).toBe(200);
  return (await stock.json()).item;
}

export function spareRow(page: Page, name: string) {
  return page
    .getByRole("region", { name: "Inventory" })
    .getByRole("button")
    .filter({ has: page.getByText(name, { exact: true }) });
}
