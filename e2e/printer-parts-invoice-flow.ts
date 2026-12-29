import { expect, type Page } from "@playwright/test";
import { printerPartsInvoice } from "./printer-parts-invoice-file";

const parts = "/printers/parts";
export const invoiceApi = `/api${parts}/invoices`;
export const nozzleName = "Hardened Steel Nozzle 0.4mm";

interface Order {
  id: string;
  revision: number;
  order_number: string | null;
  lines: Array<{ index: number; item_id: string; ordered: number; received: number }>;
}

export async function seedInvoicePart(page: Page) {
  const reply = await page.request.post(`/api${parts}`, {
    data: {
      name: nozzleName,
      part_number: "NOZZLE-FIXTURE",
      seller: "Bambu Lab",
      on_hand: 2,
    },
  });
  expect(reply.status()).toBe(201);
  const { id } = (await reply.json()) as { id: unknown };
  if (typeof id !== "string") throw new Error("The new fixture part has no ID");
  return id;
}

export async function openInvoiceReview(page: Page, order: string) {
  await page.goto(parts);
  await page.getByRole("button", { name: "Add from invoice", exact: true }).click();
  await page.getByLabel("Choose PDF", { exact: true }).setInputFiles(printerPartsInvoice(order));
  await expect(page.getByRole("heading", { name: "Review purchase", exact: true })).toBeVisible();
}

export async function partCounts(page: Page, id: string) {
  const stock = await page.request.get(`/api${parts}/${id}`);
  expect(stock.status()).toBe(200);
  return (await stock.json()).item;
}

export async function openOrders(page: Page) {
  const reply = await page.request.get(`${invoiceApi}/orders`);
  expect(reply.status()).toBe(200);
  return ((await reply.json()) as { orders: Order[] }).orders;
}
