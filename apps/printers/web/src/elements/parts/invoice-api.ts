import type { BrowserRuntime, Mutation, Resource, Session, WriteEffects } from "@prism3d/shared/runtime";
import * as z from "zod/mini";
import { detailsKey, inventoryKey, owner, type ReadAnswer, readParts, suppliesPath } from "../../fleet-data/parts";
import { createdSchema } from "../../fleet-data/parts-wire";
import {
  type InvoiceReview,
  type InvoiceSelection,
  invoiceReview,
  type OrderId,
  type OrderList,
  orderList,
  type PriorOrder,
  type ReceiptSelection,
  repeatRefusal,
} from "./invoice-wire";

const ordersKey = ["parts-orders"] as const;
const invoicesPath = `${suppliesPath}/invoices`;
const ordersPath = `${invoicesPath}/orders`;

/** An invoice visit must not send or apply a request under a different session. */
export class InvoiceRequests {
  private visit:
    | { readonly runtime: BrowserRuntime; readonly session: Session; readonly abort: AbortController }
    | undefined;

  open(runtime: BrowserRuntime) {
    this.close();
    if (runtime.session) this.visit = { runtime, session: runtime.session, abort: new AbortController() };
  }

  close() {
    this.visit?.abort.abort();
    this.visit = undefined;
  }

  get active() {
    return this.visit !== undefined && this.visit.runtime.session === this.visit.session;
  }

  async run<Input, Result>(
    mutation: Mutation<Input, Result>,
    input: (signal: AbortSignal) => Input,
    complete: (outcome: Result | undefined) => void,
  ) {
    const visit = this.visit;
    if (!visit || !this.active) return;
    const { runtime, session, abort } = visit;
    const result = await runtime.mutate(mutation, input(abort.signal)).catch(() => undefined);
    if (!abort.signal.aborted && runtime.session === session) complete(result);
  }
}

export type InvoiceError =
  | "load_failed"
  | "no_access"
  | "invoice_pdf_required"
  | "invoice_too_large"
  | "unreadable_invoice"
  | "unsupported_invoice"
  | "invalid_invoice"
  | "invalid_selection"
  | "save_failed"
  | "stale";

type Failure = { readonly status: InvoiceError };
type ReviewAnswer = { readonly status: "ready"; readonly data: InvoiceReview } | Failure;
export type ConfirmAnswer =
  { readonly status: "saved" } | { readonly status: "repeat"; readonly repeat: PriorOrder } | Failure;
export type ReceiptAnswer = { readonly status: "saved" } | Failure;

interface Upload {
  readonly file: File;
  readonly signal: AbortSignal;
}

export interface Confirmation extends Upload {
  readonly selection: InvoiceSelection;
}

interface Receipt {
  readonly id: OrderId;
  readonly selection: ReceiptSelection;
  readonly signal: AbortSignal;
}

const invoiceRefusal = z.object({
  code: z.enum(["invoice_pdf_required", "unreadable_invoice", "unsupported_invoice", "invalid_invoice"]),
});

async function reviewFailure(response: Response): Promise<Failure> {
  if (response.status === 401 || response.status === 403) return { status: "no_access" };
  if (response.status === 413) return { status: "invoice_too_large" };
  const parsed = invoiceRefusal.safeParse(await response.json().catch(() => null));
  return { status: parsed.success ? parsed.data.code : "load_failed" };
}

function saveFailure(status: number): Failure {
  if (status === 401 || status === 403) return { status: "no_access" };
  if (status >= 400 && status < 500) return { status: "invalid_selection" };
  return { status: "save_failed" };
}

function stockChanged(cache: WriteEffects) {
  cache.invalidate(inventoryKey, detailsKey, ordersKey);
}

export const reviewInvoice: Mutation<Upload, ReviewAnswer> = {
  owner,
  record: () => ["parts-invoice-review"],
  transient: true,
  async write({ file, signal }, { request }) {
    const response = await request(`${invoicesPath}/review`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
      signal,
    });
    if (!response.ok) return reviewFailure(response);
    return { status: "ready", data: invoiceReview.parse(await response.json()) };
  },
};

export const confirmInvoice: Mutation<Confirmation, ConfirmAnswer> = {
  owner,
  record: () => ["parts-invoice-confirm"],
  transient: true,
  async write({ file, selection, signal }, { request }) {
    const body = new FormData();
    body.set("file", file);
    body.set("selection", JSON.stringify(selection));
    const response = await request(`${invoicesPath}/confirm`, {
      method: "POST",
      headers: { "X-Prism3D-Parts-Invoice": "confirm" },
      body,
      signal,
    });
    if (response.status === 409) {
      const answer = repeatRefusal.safeParse(await response.json().catch(() => null));
      if (answer.success) return { status: "repeat", repeat: answer.data.repeat };
    }
    if (!response.ok) return saveFailure(response.status);
    createdSchema.parse(await response.json());
    return { status: "saved" };
  },
  effects(result, _input, cache) {
    if (result.status === "saved") stockChanged(cache);
  },
};

export const ordersResource: Resource<ReadAnswer<OrderList>> = {
  owner,
  key: ordersKey,
  oneVisit: true,
  reportRefreshing: true,
  read: (context) => readParts(context, ordersPath, orderList),
};

export const receiveOrder: Mutation<Receipt, ReceiptAnswer> = {
  owner,
  record: ({ id }) => [...ordersKey, id],
  transient: true,
  async write({ id, selection, signal }, { request }) {
    const response = await request(`${ordersPath}/${encodeURIComponent(id)}/receive`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(selection),
      signal,
    });
    if (response.status === 409) return { status: "stale" };
    return response.ok ? { status: "saved" } : saveFailure(response.status);
  },
  effects(result, _input, cache) {
    if (result.status === "saved") stockChanged(cache);
  },
};
