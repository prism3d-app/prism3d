import { html, nothing } from "lit";

const sections = ["parts", "supplies", "attention"] as const;
export type Section = (typeof sections)[number];

interface Toolbar {
  readonly section: Section;
  readonly reorderCount: number | undefined;
  readonly choose: (section: Section) => void;
  readonly addPart: () => void;
  readonly addSupply: (() => void) | undefined;
  readonly upload: (() => void) | undefined;
  readonly orders: () => void;
}

function sectionLabel(section: Section, count: number | undefined) {
  if (section === "parts") return "Parts";
  if (section === "supplies") return "Supplies";
  return count === undefined ? "Needs attention" : `Needs attention · ${count}`;
}

export function inventoryToolbar({ section, reorderCount, choose, addPart, addSupply, upload, orders }: Toolbar) {
  return html`<div class="printers-parts-toolbar">
    <div class="printers-parts-segments" role="group" aria-label="Inventory section">
      ${sections.map(
        (choice) => html`<button type="button" class="printers-parts-segment"
        data-inventory-section=${choice} aria-pressed=${section === choice}
        @click=${() => choose(choice)}>${sectionLabel(choice, reorderCount)}</button>`,
      )}
    </div>
    <div class="printers-parts-actions">
      ${addSupply ? html`<button type="button" class="link" @click=${orders}>On order</button>` : nothing}
      ${upload ? html`<button type="button" data-action="secondary" @click=${upload}>Add from invoice</button>` : nothing}
      ${
        section === "parts"
          ? html`<button type="button" data-action="primary" @click=${addPart}>Add part</button>`
          : addSupply
            ? html`<button type="button" data-action="primary" @click=${addSupply}>Add item</button>`
            : nothing
      }
    </div>
  </div>`;
}
