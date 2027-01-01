import { html, type LitElement } from "lit";
import type { Inventory, Item, StockKind } from "../../fleet-data/parts-wire";
import type { Change } from "./api";
import type { FitKind } from "./fit-fields";
import { fieldValue, previewStock, readDetails, wholeCount } from "./form-data";
import { detailsForm, type FormError, type FormState, formBlocked, stockForm } from "./forms";
import { heading } from "./presentation";

export type SupplyFormView =
  | { readonly kind: "add" }
  | { readonly kind: "edit"; readonly item: Item }
  | { readonly kind: "stock"; readonly item: Item };

interface EditorActions {
  readonly cancel: () => void;
  readonly reload: () => void;
  readonly write: (change: Change) => void;
}

export class SupplyEditor {
  private form: FormState = { kind: "editing" };
  private fits: FitKind = "unknown";
  private stock: StockKind = "use";
  private quantity = "";

  constructor(
    private readonly host: LitElement,
    private readonly focus: (selector: string) => void,
  ) {}

  reset(item?: Item) {
    this.form = { kind: "editing" };
    this.fits = item?.compatibility.kind ?? "unknown";
    this.stock = "use";
    this.quantity = "";
  }

  get conflicted() {
    return this.form.kind === "error" && this.form.error === "conflict";
  }

  startSaving() {
    if (formBlocked(this.form)) return false;
    this.form = { kind: "saving" };
    this.host.requestUpdate();
    return true;
  }

  fail(error: FormError) {
    this.form = { kind: "error", error };
    this.focus("[data-parts-feedback]");
    this.host.requestUpdate();
  }

  private clearError = () => {
    if (this.form.kind === "error" && !this.conflicted) {
      this.form = { kind: "editing" };
      this.host.requestUpdate();
    }
  };

  private saveDetails(form: FormData, view: Exclude<SupplyFormView, { kind: "stock" }>, write: EditorActions["write"]) {
    const details = readDetails(form);
    if (details.status !== "ready") return this.fail(details.status);
    if (view.kind === "edit") {
      const { id, revision } = view.item;
      write({ kind: "edit", id, revision, draft: details.draft });
    } else {
      const onHand = wholeCount(fieldValue(form, "on_hand"));
      if (onHand === undefined) return this.fail("invalid_opening");
      write({ kind: "add", draft: { ...details.draft, on_hand: onHand } });
    }
  }

  private saveStock(form: FormData, item: Item, write: EditorActions["write"]) {
    const { id, revision, on_hand } = item;
    const preview = previewStock(this.stock, on_hand, fieldValue(form, "quantity"));
    if (preview.status !== "ready") return;
    const note = fieldValue(form, "note") || null;
    write({ kind: "stock", id, revision, draft: { kind: this.stock, quantity: preview.quantity, note } });
  }

  private stockOptions(item: Item) {
    return {
      mode: this.stock,
      preview: previewStock(this.stock, item.on_hand, this.quantity),
      choose: (kind: StockKind) => {
        this.stock = kind;
        this.clearError();
        this.host.requestUpdate();
      },
      quantity: (text: string) => {
        this.quantity = text;
        this.host.requestUpdate();
      },
    };
  }

  private chooseFit = (kind: FitKind) => {
    this.fits = kind;
    this.host.requestUpdate();
  };

  render(view: SupplyFormView, { models }: Inventory, { cancel, reload, write }: EditorActions) {
    const item = "item" in view ? view.item : undefined;
    const title = { stock: "Change count", edit: "Edit item", add: "Add item" }[view.kind];
    const actions = { state: this.form, cancel, reload, input: this.clearError };
    const back = { label: item?.name ?? "Parts & supplies", go: cancel, disabled: this.form.kind === "saving" };
    const body =
      view.kind === "stock"
        ? stockForm(view.item, {
            ...actions,
            ...this.stockOptions(view.item),
            submit: (form) => this.saveStock(form, view.item, write),
          })
        : detailsForm(
            item,
            { kind: this.fits, models, choose: this.chooseFit },
            {
              ...actions,
              submit: (form) => this.saveDetails(form, view, write),
            },
          );
    return html`${heading(title, back)}${body}`;
  }
}
