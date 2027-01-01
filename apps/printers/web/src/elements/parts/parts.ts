import { runtimeFor, type Session } from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import { readyData } from "../../fleet-data/parts";
import type { Inventory, ItemId } from "../../fleet-data/parts-wire";
import { type Change, changeInventory, PartsResources } from "./api";
import { CatalogWorkflow } from "./catalog-workflow";
import { IndividualParts } from "./individual";
import { InvoiceWorkflow } from "./invoice-workflow";
import { heading, inventoryList, itemScreen, readStatus, savedMessage } from "./presentation";
import { SupplyEditor, type SupplyFormView } from "./supply-editor";
import "./parts.css";
import "./invoice.css";
import "./catalog.css";

type View =
  | { readonly kind: "list" }
  | { readonly kind: "detail"; readonly id: ItemId; readonly receipt?: string }
  | SupplyFormView;
type Section = "parts" | "supplies";

class Parts extends LitElement {
  private focusOn = (selector: string) => {
    this.focusNext = selector;
  };
  private readonly resources = new PartsResources(this);
  private readonly individual = new IndividualParts(this, this.focusOn, (part) => {
    if (part.details.catalog_entry) this.catalog.unlink(part);
    else this.catalog.link(part);
  });
  private readonly catalog = new CatalogWorkflow(
    this,
    this.focusOn,
    () => {
      this.chooseSection("supplies");
      this.show({ kind: "add" });
    },
    (id, message) => this.individual.reveal(id, message),
  );
  private readonly editor = new SupplyEditor(this, this.focusOn);
  private readonly invoices = new InvoiceWorkflow(this, this.focusOn, () => this.show({ kind: "add" }));
  private session: Session | null = null;
  private section: Section = "parts";
  private suppliesActive = false;
  private pendingInvoice = false;
  private view: View = { kind: "list" };
  private onlyReorder = false;
  private focusNext: string | undefined;

  protected override createRenderRoot() {
    return this;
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
    const supplies = this.section === "supplies";
    if (supplies !== this.suppliesActive) {
      this.suppliesActive = supplies;
      this.resources.connect(runtime, supplies);
    }
    this.resources.show(runtime, this.itemId);
    this.individual.observe(runtime, !supplies);
    if (this.pendingInvoice && readyData(this.resources.inventory.value)) {
      this.pendingInvoice = false;
      this.invoices.openInvoice();
    }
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
    this.individual.reset();
    this.catalog.reset();
    this.section = "parts";
    this.pendingInvoice = false;
    this.view = { kind: "list" };
    this.onlyReorder = false;
    this.focusNext = undefined;
    this.editor.reset();
  }

  private show(view: View) {
    this.view = view;
    this.editor.reset("item" in view ? view.item : undefined);
    this.focusNext = "h1";
    this.requestUpdate();
  }

  private open = (id: ItemId) => this.show({ kind: "detail", id });
  private list = () => this.show({ kind: "list" });

  private reloadItem = () => {
    const id = this.itemId;
    if (id === undefined) return;
    this.open(id);
    // Keep forms closed until the current server revision can be reviewed.
    this.resources.detail.retry();
    this.resources.inventory.retry();
  };

  private write = async (change: Change) => {
    if (!this.editor.startSaving()) return;
    const view = this.view;
    const session = this.session;
    const runtime = runtimeFor(this.ownerDocument);
    const result = await runtime.mutate(changeInventory, change).catch(() => ({ status: "save_failed" as const }));
    if (!this.isConnected || this.view !== view || runtime.session !== session) return;
    if (result.status === "missing" && this.itemId) return this.open(this.itemId);
    if (result.status !== "saved") return this.editor.fail(result.status);
    const receipt = savedMessage(change);
    this.show({ kind: "detail", id: result.id, receipt });
  };

  private leaveItemForm = () => {
    if (this.editor.conflicted) return this.reloadItem();
    if (this.itemId) this.open(this.itemId);
  };

  private chooseSection = (section: Section) => {
    if (this.section === section) return;
    this.individual.reset();
    this.invoices.reset();
    this.catalog.reset();
    this.section = section;
    this.pendingInvoice = false;
    this.view = { kind: "list" };
    this.focusNext = `[data-inventory-section="${section}"]`;
    this.requestUpdate();
  };

  private tabs() {
    return html`<div class="printers-parts-toolbar">
      <div class="printers-parts-segments" role="group" aria-label="Inventory section">
        ${(["parts", "supplies"] as const).map(
          (section) => html`<button type="button" class="printers-parts-segment"
            data-inventory-section=${section} aria-pressed=${this.section === section}
            @click=${() => this.chooseSection(section)}>${section === "parts" ? "Parts" : "Supplies"}</button>`,
        )}
      </div>
      ${
        this.section === "parts"
          ? html`<div class="printers-parts-actions">
            <button type="button" data-action="secondary" @click=${() => {
              this.chooseSection("supplies");
              this.pendingInvoice = true;
            }}>Add from invoice</button>
            <button type="button" data-action="primary" @click=${this.catalog.start}>Add part</button>
          </div>`
          : nothing
      }
    </div>`;
  }

  private renderForm(view: SupplyFormView, inventory: Inventory) {
    return this.editor.render(view, inventory, {
      cancel: view.kind === "add" ? this.list : this.leaveItemForm,
      reload: this.reloadItem,
      write: this.write,
    });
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
    if (this.section === "parts") {
      return this.catalog.render(this.individual.availableParts) ?? this.individual.render(this.tabs(), this.session);
    }
    const read = this.resources.inventory.value;
    const inventory = readyData(read);
    const invoice = this.invoices.render(inventory?.items ?? []);
    if (invoice) return invoice;
    const status = readStatus(read, "inventory", () => this.resources.inventory.retry());
    if (!inventory) return html`${heading()}${this.tabs()}${status}`;
    if (this.view.kind === "add") return this.renderForm(this.view, inventory);
    if (this.view.kind !== "list") return this.renderItem(inventory);
    return html`${heading()}${this.tabs()}${status}${this.invoices.notice}${inventoryList(inventory, {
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
