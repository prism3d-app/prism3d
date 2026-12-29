import { ResourceController, runtimeFor } from "@prism3d/shared/runtime";
import { html, type LitElement, nothing } from "lit";
import { newId } from "../../../../../../shared/web/src/new-id";
import type { Item } from "../../fleet-data/parts-wire";
import { confirmInvoice, InvoiceRequests, ordersResource, receiveOrder, reviewInvoice } from "./invoice-api";
import { orderReceipt, ordersPage, purchaseArrivals, savingPage } from "./invoice-arrivals";
import {
  type Arrivals,
  type Attempt,
  afterPurchase,
  afterReceipt,
  type IntakeStatus,
  type InvoiceScreen,
  outstanding,
  prepareReview,
  purchaseLines,
  type Receipt,
  type SaveDestination,
  summarizeReview,
  toReceive,
} from "./invoice-draft";
import { invoiceIntake } from "./invoice-intake";
import { invoiceReviewPage } from "./invoice-review";
import type { LineIndex } from "./invoice-wire";

/** Owns invoice files and order UI for one Parts & supplies visit. */
export class InvoiceWorkflow {
  private readonly orders: ResourceController<Awaited<ReturnType<typeof ordersResource.read>>>;
  private readonly requests = new InvoiceRequests();
  private screen: InvoiceScreen = { kind: "closed" };
  // Rendered handlers reference drafts, never the PDF.
  private file: File | undefined;

  constructor(
    private readonly host: LitElement,
    private readonly focus: (selector: string) => void,
    private readonly manual: () => void,
  ) {
    this.orders = new ResourceController(host);
  }

  reset() {
    this.requests.close();
    this.file = undefined;
    this.screen = { kind: "closed" };
    this.orders.use(undefined, undefined);
  }

  private show(screen: InvoiceScreen, focus?: string) {
    this.screen = screen;
    if (focus) this.focus(focus);
    this.host.requestUpdate();
  }

  openInvoice = () => {
    this.file = undefined;
    this.requests.open(runtimeFor(this.host.ownerDocument));
    this.show({ kind: "choose" }, "h1");
  };
  openOrders = () => {
    const runtime = runtimeFor(this.host.ownerDocument);
    this.requests.open(runtime);
    this.orders.use(runtime, ordersResource);
    this.show({ kind: "orders" }, "h1");
  };

  private close = () => {
    this.reset();
    this.show({ kind: "closed" }, "h1");
  };

  private read(state: IntakeStatus, file: File, items: readonly Item[]) {
    if (this.screen !== state || state.kind === "reading" || !this.requests.active) return;
    this.file = file;
    this.show({ kind: "reading" });
    void this.requests.run(
      reviewInvoice,
      (signal) => ({ file, signal }),
      (result) => {
        if (result?.status !== "ready") {
          const error = result?.status ?? "load_failed";
          if (error !== "load_failed") this.file = undefined;
          return this.show({ kind: "read_error", error }, "[data-invoice-feedback]");
        }
        const draft = { review: result.data, lines: prepareReview(result.data, items) };
        this.show({ kind: "review", draft }, "h1");
      },
    );
  }

  private renderIntake(state: IntakeStatus, items: readonly Item[]) {
    return invoiceIntake(state, {
      back: this.close,
      manual: () => {
        this.reset();
        this.manual();
      },
      review: (file) => this.read(state, file, items),
      retry: () => {
        if (this.file) this.read(state, this.file, items);
      },
    });
  }

  private renderReview(state: Extract<InvoiceScreen, { kind: "review" }>, items: readonly Item[]) {
    const { draft, editor } = state;
    return invoiceReviewPage(
      { ...draft, editor, items },
      {
        back: this.openInvoice,
        cancel: this.close,
        advance: () => {
          if (this.screen.kind !== "review") return;
          const active = this.screen.draft;
          const summary = summarizeReview(active.lines, items);
          if (summary.ready) {
            this.show(
              { kind: "arrivals", draft: active, lines: summary.selected, mode: undefined, counts: new Map() },
              "h1",
            );
          }
        },
        edit: (next) =>
          this.show({
            ...state,
            editor: editor?.index === next.index && editor.kind === next.kind ? undefined : next,
          }),
        update: (index, changes) => {
          const active = this.screen;
          if (active.kind !== "review") return;
          const lines = active.draft.lines.map((line) => (line.line.index === index ? { ...line, ...changes } : line));
          this.show({
            ...active,
            draft: { ...active.draft, lines },
            editor: changes.decision?.kind === "skip" ? undefined : active.editor,
          });
        },
      },
    );
  }

  private editCount = (index: LineIndex, value: string) => {
    const state = this.screen;
    if (state.kind === "arrivals" || state.kind === "receipt") {
      this.show({ ...state, counts: new Map(state.counts).set(index, value) });
    }
  };

  private renderArrivals(state: Arrivals) {
    return purchaseArrivals(state.lines, {
      mode: state.mode,
      counts: state.counts,
      edit: this.editCount,
      choose: (mode) => this.show({ ...state, mode }),
      back: () => this.show({ kind: "review", draft: state.draft }, "h1"),
      cancel: this.close,
      save: () => {
        const lines = purchaseLines(state.lines, state.mode, state.counts);
        if (!lines) return;
        const selection = { id: newId(), repeat: state.draft.review.repeat?.id ?? null, lines };
        this.save({ kind: "purchase", from: state, selection });
      },
    });
  }

  private showOrders = () => this.show({ kind: "orders" }, "h1");

  private renderReceipt(state: Receipt) {
    return orderReceipt(state.order, {
      counts: state.counts,
      edit: this.editCount,
      back: this.showOrders,
      save: () => {
        const lines = toReceive(outstanding(state.order), state.counts);
        if (lines) this.save({ kind: "receipt", from: state, selection: { revision: state.order.revision, lines } });
      },
    });
  }

  private save(attempt: Attempt) {
    if (this.screen.kind === "saving") return;
    const file = this.file;
    if (attempt.kind === "purchase" && !file) return;
    // Keep the payload and ID together after a possibly successful request.
    this.show({ kind: "saving", attempt }, "h1");
    if (attempt.kind === "purchase" && file) {
      void this.requests.run(
        confirmInvoice,
        (signal) => ({ file, selection: attempt.selection, signal }),
        (result) => this.settleSave(afterPurchase(attempt, result)),
      );
    } else if (attempt.kind === "receipt") {
      void this.requests.run(
        receiveOrder,
        (signal) => ({ id: attempt.from.order.id, selection: attempt.selection, signal }),
        (result) => this.settleSave(afterReceipt(attempt, result)),
      );
    }
  }

  private settleSave(next: SaveDestination) {
    if (next.kind === "added") this.file = undefined;
    if (next.kind === "review") return this.show(next, "[data-invoice-repeat]");
    const failed = next.kind === "save_error" || (next.kind === "orders" && next.notice === "stale");
    this.show(next, failed ? "[data-invoice-feedback]" : "h1");
  }

  get notice() {
    return this.screen.kind === "added" ? html`<p role="status">Purchase added.</p>` : nothing;
  }

  render(items: readonly Item[]) {
    const state = this.screen;
    if (state.kind === "closed" || state.kind === "added") return undefined;
    if (state.kind === "review") return this.renderReview(state, items);
    if (state.kind === "arrivals") return this.renderArrivals(state);
    if (state.kind === "receipt") return this.renderReceipt(state);
    if (state.kind === "orders")
      return ordersPage(this.orders.value, state.notice, {
        back: this.close,
        retry: () => {
          this.orders.retry();
          this.showOrders();
        },
        receive: (order) => this.show({ kind: "receipt", order, counts: new Map() }, "h1"),
      });
    if (state.kind === "saving" || state.kind === "save_error") {
      const { attempt } = state;
      return savingPage(attempt.kind, state.kind === "save_error" ? state.error : undefined, {
        retry: () => this.save(attempt),
        back: () => this.show(attempt.from, "h1"),
        cancel: attempt.kind === "purchase" ? this.close : this.showOrders,
      });
    }
    return this.renderIntake(state, items);
  }
}
