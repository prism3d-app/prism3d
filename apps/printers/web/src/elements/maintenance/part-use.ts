import { type BrowserRuntime, ResourceController } from "@prism3d/shared/runtime";
import { html, nothing, type ReactiveControllerHost } from "lit";
import { inventoryResource, type ReadAnswer, readyData } from "../../fleet-data/parts";
import type { Inventory, Item } from "../../fleet-data/parts-wire";
import type { Entry } from "./api";

export class StockChoices {
  private readonly inventory: ResourceController<ReadAnswer<Inventory>>;
  private picking = false;

  constructor(host: ReactiveControllerHost) {
    this.inventory = new ResourceController(host);
  }

  show(runtime: BrowserRuntime, entry: Entry | undefined) {
    const picking = !!(entry?.can_correct && entry.task_id && !entry.part_used);
    if (this.picking === picking) return;
    this.picking = picking;
    this.inventory.use(runtime, picking ? inventoryResource : undefined);
  }

  get items() {
    return readyData(this.inventory.value)?.items;
  }
}

export interface StockPicker {
  readonly items: readonly Item[] | undefined;
  readonly part: string | undefined;
  readonly choose: (id: string) => void;
}

export function partUseText(used: NonNullable<Entry["part_used"]>) {
  return `Used ${used.name}${used.unit ? ` (1 ${used.unit})` : ""}${used.deducted ? "" : " · No stock deducted"}`;
}

export function partUsed(entry: Entry, { items, part, choose }: StockPicker) {
  if (entry.part_used) {
    return html`<p class="printers-maintenance-muted">${partUseText(entry.part_used)}</p>`;
  }
  if (!entry.task_id) return nothing;
  const selected = items?.find(({ id }) => id === part);
  const hint =
    selected?.on_hand === 0
      ? "None left. The part is recorded and stock stays at zero. Nothing is returned if this entry is removed."
      : items?.length === 0
        ? "No items in Parts & supplies. You can still save maintenance details."
        : "From Parts & supplies. When in stock, its count goes down by one. Maintenance works without it.";
  return html`<div class="text-field">
    <label for="maintenance-stock-part">Part used (optional)</label>
    <select class="printers-maintenance-input" id="maintenance-stock-part" name="stock_part_id"
      aria-describedby="maintenance-stock-part-hint" ?disabled=${!items?.length}
      @change=${(event: Event) => {
        if (event.currentTarget instanceof HTMLSelectElement) choose(event.currentTarget.value);
      }}>
      <option value="" ?selected=${!selected}>None</option>
      ${items?.map(
        (item) => html`<option value=${item.id} ?selected=${item.id === selected?.id}>
        ${item.name} · ${item.on_hand > 0 ? `${item.on_hand} on hand${item.unit ? ` (${item.unit})` : ""}` : "None left"}
      </option>`,
      )}
    </select>
    <span class="printers-maintenance-hint" id="maintenance-stock-part-hint" aria-live="polite">${hint}</span>
  </div>`;
}
