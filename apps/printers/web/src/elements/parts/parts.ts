import { type BrowserRuntime, runtimeFor, type Session } from "@prism3d/shared/runtime";
import { html, LitElement, type PropertyValues, type TemplateResult } from "lit";
import type { FittedPrinter } from "../../fleet-data/fitted-parts";
import { readyData } from "../../fleet-data/parts";
import type { Inventory, ItemId } from "../../fleet-data/parts-wire";
import { type Change, changeInventory, PartsResources } from "./api";
import { FittedEditor } from "./fitted-editor";
import { IndividualParts } from "./individual";
import { inventoryToolbar, type Section } from "./inventory-toolbar";
import { InvoiceWorkflow } from "./invoice-workflow";
import { PartIntake } from "./part-intake";
import { heading, inventoryList, itemScreen, needsReorder, readStatus, savedMessage } from "./presentation";
import { SupplyEditor, type SupplyFormView } from "./supply-editor";
import "./parts.css";
import "./wear.css";
import "./invoice.css";
import "./catalog.css";
import "./fitted.css";

type View =
  | { readonly kind: "list" }
  | { readonly kind: "detail"; readonly id: ItemId; readonly receipt?: string }
  | SupplyFormView;
class Parts extends LitElement {
  static override properties = { fittedPrinter: { attribute: false } };
  declare fittedPrinter: FittedPrinter | undefined;
  private focusOn = (selector: string) => {
    this.focusNext = selector;
  };
  private readonly resources = new PartsResources(this);
  private readonly fitted = new FittedEditor(this, this.focusOn);
  private readonly individual = new IndividualParts(this, this.focusOn, (part) => {
    if (part.details.catalog_entry) this.catalog.unlink(part);
    else this.catalog.link(part);
  });
  private readonly catalog = new PartIntake(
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
  private pendingInvoice = false;
  private view: View = { kind: "list" };
  private focusNext: string | undefined;

  protected override createRenderRoot() {
    return this;
  }

  override disconnectedCallback() {
    this.resetVisit();
    super.disconnectedCallback();
  }

  protected override willUpdate(changes: PropertyValues<this>) {
    const runtime = runtimeFor(this.ownerDocument);
    if (this.session !== runtime.session) {
      this.session = runtime.session;
      this.resetVisit();
    }
    if (!this.hasUpdated || changes.has("fittedPrinter")) this.resources.connect(runtime, !this.fittedPrinter);
    this.fitted.observe(runtime, this.fittedPrinter);
    if (this.fittedPrinter) {
      this.resources.show(runtime, undefined);
      this.individual.observe(runtime, undefined);
    } else this.observeInventory(runtime);
  }

  private observeInventory(runtime: BrowserRuntime) {
    this.resources.show(runtime, this.itemId);
    this.individual.observe(runtime, this.section);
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
    this.fitted.reset();
    this.catalog.reset();
    this.section = "parts";
    this.pendingInvoice = false;
    this.view = { kind: "list" };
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
    this.individual.reset(false);
    this.invoices.reset();
    this.catalog.reset();
    this.section = section;
    this.pendingInvoice = false;
    this.view = { kind: "list" };
    this.focusNext = `[data-inventory-section="${section}"]`;
    this.requestUpdate();
  };

  private startInvoice = () => {
    if (this.section === "parts") this.chooseSection("supplies");
    this.pendingInvoice = true;
    this.requestUpdate();
  };

  private openWorn = (id: string) => {
    this.chooseSection("parts");
    this.individual.openFromAttention(id);
  };

  private tabs(count: number | undefined, canAddSupply: boolean) {
    return inventoryToolbar({
      section: this.section,
      reorderCount: count,
      choose: this.chooseSection,
      addPart: this.catalog.start,
      addSupply: canAddSupply ? () => this.show({ kind: "add" }) : undefined,
      upload: this.section === "parts" || canAddSupply ? this.startInvoice : undefined,
      orders: this.invoices.openOrders,
    });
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
      labels: inventory,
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
    if (this.fittedPrinter) return this.fitted.render(this.session);
    const read = this.resources.inventory.value;
    const inventory = readyData(read);
    const reorder = inventory?.items.filter(needsReorder);
    const worn = this.individual.wornCount;
    const tabs = this.tabs(
      reorder && worn !== undefined ? reorder.length + worn : undefined,
      !!inventory && this.section !== "parts",
    );
    if (this.section === "parts") {
      return this.catalog.render(this.individual.availableParts) ?? this.individual.render(tabs, this.session);
    }
    return this.renderSupplies(tabs, inventory, reorder);
  }

  private renderSupplies(tabs: TemplateResult, inventory: Inventory | undefined, reorder: Inventory["items"] = []) {
    const invoice = this.invoices.render(inventory?.items ?? []);
    if (invoice) return invoice;
    if (inventory && this.view.kind === "add") return this.renderForm(this.view, inventory);
    if (inventory && this.view.kind !== "list") return this.renderItem(inventory);
    return this.renderAttentionAndSupplies(tabs, inventory, reorder);
  }

  private renderAttentionAndSupplies(
    tabs: TemplateResult,
    inventory: Inventory | undefined,
    reorder: Inventory["items"],
  ) {
    const status = readStatus(this.resources.inventory.value, "inventory", () => this.resources.inventory.retry());
    const attention = this.section === "attention";
    const wornParts = attention ? this.individual.renderAttention(this.openWorn) : undefined;
    if (!inventory) return html`${heading()}${tabs}${status}${wornParts}`;
    const items = attention ? reorder : inventory.items;
    return html`${heading()}${tabs}${status}${this.invoices.notice}${wornParts}${inventoryList(items, inventory, attention, this.open)}`;
  }
}

export { Parts as element };
