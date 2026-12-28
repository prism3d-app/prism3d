import { html, nothing } from "lit";
import type { OpenModel } from "../../open/open-model";
import type { Item, Notice, Ready } from "../../open/worker-side";
import { type Group, notices, partCount } from "./notices";

type Plate = Ready["plates"][number];
const numberOf = (plate: Plate) => String(plate.number).padStart(2, "0");

// Keep the selection and dismissals with this browser copy, not with the page or the file name.
const views = new WeakMap<OpenModel, Plates>();

export function platesFor(model: OpenModel, ready: Ready) {
  let view = views.get(model);
  if (!view) {
    view = new Plates(model, ready);
    views.set(model, view);
  }
  return view;
}

function partRow(item: Item) {
  return html`
    <li class="slicer-page-part">
      <span aria-hidden="true">○</span>
      <bdi>${item.name || `Part ${item.index + 1}`}</bdi>
      ${item.printable ? nothing : html`<span class="slicer-page-caption">Not printable</span>`}
      ${
        item.warning
          ? html`
        <svg class="slicer-page-mark" role="img" aria-label="Warning" viewBox="0 0 16 16" width="16" height="16"
          fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <path d="M8 1.5 15 14H1Z M8 6v3 M8 11.5v.1"></path>
        </svg>`
          : nothing
      }
    </li>`;
}

class Plates {
  readonly #dismissed = new Set<Group>();
  readonly #notices: Notice[] = [];
  #parts: Item[] = [];
  #selected: Plate | undefined;
  #readingParts = false;
  #readingNotices = false;
  update: (() => void) | undefined;

  constructor(
    private readonly model: OpenModel,
    private readonly ready: Ready,
  ) {
    const [first] = ready.plates;
    if (first) this.#select(first);
    if (ready.warnings) void this.#moreNotices();
  }

  #select(plate: Plate) {
    this.#parts = [];
    this.#selected = plate;
    this.#readingParts = false;
    if (plate.items) void this.#moreParts();
    this.update?.();
  }

  #moreParts = async () => {
    const parts = this.#parts;
    if (!this.#selected || this.#readingParts) return;
    this.#readingParts = true;
    this.update?.();
    const rows = await this.model.items(this.#selected.number, parts.length);
    // A later selection, even of the same plate, has its own list.
    if (!rows || parts !== this.#parts) return;
    parts.push(...rows);
    this.#readingParts = false;
    this.update?.();
  };

  #moreNotices = async () => {
    this.#readingNotices = true;
    this.update?.();
    const rows = await this.model.warnings(this.#notices.length);
    if (!rows) return;
    this.#dismissed.clear();
    this.#notices.push(...rows);
    this.#readingNotices = false;
    this.update?.();
  };

  #plate(plate: Plate) {
    const selected = this.#selected === plate;
    return html`
      <button type="button" class="slicer-page-plate" aria-pressed=${selected}
        aria-label="Plate ${numberOf(plate)} ${plate.name ?? ""}" @click=${() => this.#select(plate)}>
        <span>${plate.name ? `${numberOf(plate)}　${plate.name}` : `Plate ${numberOf(plate)}`}</span>
        <span class="slicer-page-caption">${plate.items}</span>
        <span class="slicer-page-caption">Not sliced</span>
      </button>
      ${selected ? this.#list(plate) : nothing}`;
  }

  #list(plate: Plate) {
    return html`
      <ul class="slicer-page-parts" aria-label="Parts on plate ${numberOf(plate)}" aria-busy=${this.#readingParts}>
        ${this.#parts.map(partRow)}
      </ul>
      ${
        this.#parts.length < plate.items && !this.#readingParts
          ? html`<button type="button" data-action="text" @click=${this.#moreParts}>Show more parts</button>`
          : nothing
      }`;
  }

  #dismiss = (group: Group) => {
    this.#dismissed.add(group);
    this.update?.();
  };

  render() {
    const plate = this.#selected;
    return html`
      <div class="slicer-page-workspace">
        <section class="slicer-page-panel" aria-label="Plates and parts">
          <h2 class="slicer-page-name">Plates & parts</h2>
          ${this.ready.plates.map((entry) => this.#plate(entry))}
          <div class="slicer-page-source">
            <span class="slicer-page-caption">Source</span>
            <p>Not supplied</p>
            <span class="slicer-page-caption">Local file</span>
          </div>
        </section>
        <div class="slicer-page-notices" aria-busy=${this.#readingNotices}>
          ${notices(this.#notices, this.#dismissed, this.#dismiss)}
          ${
            this.#notices.length < this.ready.warnings && !this.#readingNotices
              ? html`<button type="button" data-action="secondary" @click=${this.#moreNotices}>Show more items</button>`
              : nothing
          }
        </div>
      </div>
      <footer class="slicer-page-status">
        ${
          plate
            ? html`<span>Plate ${numberOf(plate)} ${plate.name ? ` / ${plate.name}` : nothing}</span>
          <span class="slicer-page-caption">${partCount(plate.items)}</span>`
            : nothing
        }
        <span class="slicer-page-caption">${this.ready.format.toUpperCase()} · This browser</span>
      </footer>`;
  }
}
