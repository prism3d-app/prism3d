import { runtimeFor, type Session } from "@prism3d/shared/runtime";
import { html, LitElement } from "lit";
import { readyData } from "../../fleet-data/parts";
import type { Inventory, Item, ItemId, StockKind } from "../../fleet-data/parts-wire";
import { type Change, changeInventory, PartsResources } from "./api";
import { fieldValue, previewStock, readDetails, wholeCount } from "./form-data";
import { detailsForm, type FitKind, type FormError, type FormState, formBlocked, stockForm } from "./forms";
import { InvoiceWorkflow } from "./invoice-workflow";
import { heading, inventoryList, itemScreen, readStatus, savedMessage } from "./presentation";
import "./parts.css";
import "./invoice.css";

type FormView =
  | { readonly kind: "add" }
  | { readonly kind: "edit"; readonly item: Item }
  | { readonly kind: "stock"; readonly item: Item };
type View =
  { readonly kind: "list" } | { readonly kind: "detail"; readonly id: ItemId; readonly receipt?: string } | FormView;

class Parts extends LitElement {
  private readonly resources = new PartsResources(this);
  private readonly invoices = new InvoiceWorkflow(
    this,
    (selector) => {
      this.focusNext = selector;
    },
    () => this.show({ kind: "add" }),
  );
  private session: Session | null = null;
  private view: View = { kind: "list" };
  private onlyReorder = false;
  private form: FormState = { kind: "editing" };
  private fits: FitKind = "unknown";
  private stock: StockKind = "use";
  private quantity = "";
  private focusNext: string | undefined;

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.resources.connect(runtimeFor(this.ownerDocument));
  }

  override disconnectedCallback() {
    this.resetVisit();
    super.disconnectedCallback();
  }

  protected override willUpdate() {
    const runtime = runtimeFor(this.ownerDocument);
    if (this.session !== runtime.session) {
      this.session = runtime.session;
      this.resetVisit();
    }
    this.resources.show(runtime, this.itemId);
  }

  protected override updated() {
    if (this.focusNext) this.querySelector<HTMLElement>(this.focusNext)?.focus();
    this.focusNext = undefined;
  }

  private get itemId() {
    if (this.view.kind === "detail") return this.view.id;
    return "item" in this.view ? this.view.item.id : undefined;
  }

  private resetVisit() {
    this.invoices.reset();
    this.view = { kind: "list" };
    this.onlyReorder = false;
    this.focusNext = undefined;
    this.form = { kind: "editing" };
  }

  private show(view: View) {
    this.view = view;
    this.form = { kind: "editing" };
    this.fits = "item" in view ? view.item.compatibility.kind : "unknown";
    this.stock = "use";
    this.quantity = "";
    this.focusNext = "h1";
    this.requestUpdate();
  }

  private open = (id: ItemId) => this.show({ kind: "detail", id });
  private list = () => this.show({ kind: "list" });
  private clearError = () => {
    if (this.form.kind === "error" && this.form.error !== "conflict") {
      this.form = { kind: "editing" };
      this.requestUpdate();
    }
  };

  private reloadItem = () => {
    const id = this.itemId;
    if (id === undefined) return;
    this.open(id);
    // Keep forms closed until the current server revision can be reviewed.
    this.resources.detail.retry();
    this.resources.inventory.retry();
  };

  private setError(error: FormError) {
    this.form = { kind: "error", error };
    this.focusNext = "[data-parts-feedback]";
    this.requestUpdate();
  }

  private async write(change: Change) {
    if (formBlocked(this.form)) return;
    const view = this.view;
    const session = this.session;
    this.form = { kind: "saving" };
    this.requestUpdate();
    const runtime = runtimeFor(this.ownerDocument);
    const result = await runtime.mutate(changeInventory, change).catch(() => ({ status: "save_failed" as const }));
    if (!this.isConnected || this.view !== view || runtime.session !== session) return;
    if (result.status === "missing" && this.itemId) return this.open(this.itemId);
    if (result.status !== "saved") return this.setError(result.status);
    const receipt = savedMessage(change);
    this.show({ kind: "detail", id: result.id, receipt });
  }

  private saveDetails = (form: FormData) => {
    const details = readDetails(form);
    if (details.status !== "ready") return this.setError(details.status);
    if (this.view.kind === "edit") {
      const { id, revision } = this.view.item;
      void this.write({ kind: "edit", id, revision, draft: details.draft });
    } else if (this.view.kind === "add") {
      const onHand = wholeCount(fieldValue(form, "on_hand"));
      if (onHand === undefined) return this.setError("invalid_opening");
      void this.write({ kind: "add", draft: { ...details.draft, on_hand: onHand } });
    }
  };

  private saveStock = (form: FormData) => {
    if (this.view.kind !== "stock") return;
    const { id, revision, on_hand } = this.view.item;
    const preview = previewStock(this.stock, on_hand, fieldValue(form, "quantity"));
    if (preview.status !== "ready") return;
    const note = fieldValue(form, "note") || null;
    void this.write({ kind: "stock", id, revision, draft: { kind: this.stock, quantity: preview.quantity, note } });
  };

  private formActions(item: Item | undefined) {
    return {
      state: this.form,
      cancel: item ? this.leaveItemForm : this.list,
      reload: this.reloadItem,
      input: this.clearError,
    };
  }

  private leaveItemForm = () => {
    if (this.form.kind === "error" && this.form.error === "conflict") return this.reloadItem();
    if (this.itemId) this.open(this.itemId);
  };

  private renderStock(item: Item, actions: ReturnType<Parts["formActions"]>) {
    return stockForm(item, {
      ...actions,
      submit: this.saveStock,
      mode: this.stock,
      preview: previewStock(this.stock, item.on_hand, this.quantity),
      choose: (kind) => {
        this.stock = kind;
        this.clearError();
        this.requestUpdate();
      },
      quantity: (text) => {
        this.quantity = text;
        this.requestUpdate();
      },
    });
  }

  private chooseFit = (kind: FitKind) => {
    this.fits = kind;
    this.requestUpdate();
  };

  private renderForm(view: FormView, inventory: Inventory) {
    const item = "item" in view ? view.item : undefined;
    const title = { stock: "Change count", edit: "Edit item", add: "Add item" }[view.kind];
    const actions = this.formActions(item);
    const back = { label: item?.name ?? "Parts & supplies", go: actions.cancel, disabled: this.form.kind === "saving" };
    const fits = { kind: this.fits, models: inventory.models, choose: this.chooseFit };
    const body =
      view.kind === "stock"
        ? this.renderStock(view.item, actions)
        : detailsForm(item, fits, {
            ...actions,
            submit: this.saveDetails,
          });
    return html`${heading(title, back)}${body}`;
  }

  private renderItem(inventory: Inventory) {
    const read = this.resources.detail.value;
    const detail = readyData(read);
    const view = this.view;
    if (detail && (view.kind === "edit" || view.kind === "stock")) return this.renderForm(view, inventory);
    const name = detail?.item.name ?? inventory.items.find(({ id }) => id === this.itemId)?.name ?? "Item details";
    return itemScreen({
      name,
      read,
      models: inventory.models,
      receipt: view.kind === "detail" ? view.receipt : undefined,
      back: this.list,
      retry: () => this.resources.detail.retry(),
      actions: (item, fresh) => ({
        author: (id) => this.resources.author(id, this.session?.access.profile),
        disabled: !fresh,
        edit: () => this.show({ kind: "edit", item }),
        stock: () => this.show({ kind: "stock", item }),
      }),
    });
  }

  protected override render() {
    const read = this.resources.inventory.value;
    const inventory = readyData(read);
    const invoice = this.invoices.render(inventory?.items ?? []);
    if (invoice) return invoice;
    const status = readStatus(read, "inventory", () => this.resources.inventory.retry());
    if (!inventory) return html`${heading()}${status}`;
    if (this.view.kind === "add") return this.renderForm(this.view, inventory);
    if (this.view.kind !== "list") return this.renderItem(inventory);
    return html`${heading()}${status}${this.invoices.notice}${inventoryList(inventory, {
      onlyReorder: this.onlyReorder,
      setFilter: (onlyReorder) => {
        this.onlyReorder = onlyReorder;
        this.requestUpdate();
      },
      open: this.open,
      add: () => this.show({ kind: "add" }),
      upload: this.invoices.openInvoice,
      orders: this.invoices.openOrders,
    })}`;
  }
}

export { Parts as element };
