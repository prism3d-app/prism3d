import { expect } from "bun:test";
import { fireEvent } from "@testing-library/dom";
import * as z from "zod/mini";
import type { InvoiceReview, Order } from "../invoice-wire";
import { listUrl, type mount, nozzle } from "./fixture";

export const reviewUrl = `${listUrl}/invoices/review`;
export const confirmUrl = `${listUrl}/invoices/confirm`;
export const ordersUrl = `${listUrl}/invoices/orders`;
export const id = "f6b38c6f-407f-4459-a483-80669c471ffe";
export const prior = { id: "82609509-9beb-49f7-96e7-a74175eb7358", added_on: "2026-12-15" };

export const review: InvoiceReview = {
  vendor: "bambu_lab",
  seller: "Bambu Lab",
  order_number: "BL-20731",
  bought_on: "2026-12-14",
  currency: "USD",
  repeat: null,
  lines: [
    {
      index: 0,
      name: "Filament",
      variant: "Red",
      sku: "FIL",
      quantity: 1,
      net_total: "20",
      kind: "excluded",
      reason: "filament",
    },
    {
      index: 1,
      name: "Nozzle",
      variant: "0.4 mm",
      sku: "NOZ",
      quantity: 2,
      net_total: "29.98",
      kind: "review",
      suggested_item: nozzle.id,
      check_pack_count: false,
    },
    {
      index: 2,
      name: "Lubricant",
      variant: "3-pack",
      sku: null,
      quantity: 2,
      net_total: "6.5",
      kind: "review",
      suggested_item: null,
      check_pack_count: true,
    },
    {
      index: 3,
      name: "Hotend",
      variant: null,
      sku: null,
      quantity: 1,
      net_total: "15",
      kind: "review",
      suggested_item: null,
      check_pack_count: false,
    },
  ],
};

export const simpleReview: InvoiceReview = { ...review, lines: review.lines.slice(1, 2) };
export const order: Order = {
  id,
  revision: 7,
  seller: review.seller,
  order_number: review.order_number,
  bought_on: review.bought_on,
  lines: [
    { index: 1, item_id: nozzle.id, name: nozzle.name, ordered: 3, received: 0 },
    { index: 2, item_id: prior.id, name: "Lubricant", ordered: 2, received: 2 },
  ],
};

export const saved = () => Response.json({ id }, { status: 201 });
export const refused = (status: number, code?: string) => Response.json(code ? { code } : {}, { status });

type Screen = ReturnType<typeof mount>["screen"];

export async function click(screen: Screen, name: string) {
  fireEvent.click(await screen.findByRole("button", { name }));
}

export async function upload(screen: Screen) {
  const input = await screen.findByLabelText("Choose PDF");
  const file = new File(["%PDF example"], "purchase.pdf", { type: "application/pdf" });
  fireEvent.change(input, { target: { files: [file] } });
  return file;
}

export async function startReview(screen: Screen) {
  await click(screen, "Add from invoice");
  const file = await upload(screen);
  await screen.findByRole("heading", { name: "Review purchase" });
  return file;
}

const selected = z.object({ id: z.uuid(), repeat: z.nullable(z.uuid()), lines: z.array(z.unknown()) });

export function readSelection(request: RequestInit) {
  expect(request.method).toBe("POST");
  expect(new Headers(request.headers).get("X-Prism3D-Parts-Invoice")).toBe("confirm");
  if (!(request.body instanceof FormData)) throw new Error("Expected multipart form data");
  const selection = request.body.get("selection");
  if (typeof selection !== "string") throw new Error("Expected a JSON selection field");
  const file = request.body.get("file");
  return { file: file instanceof File ? file : null, selection: selected.parse(JSON.parse(selection)) };
}
