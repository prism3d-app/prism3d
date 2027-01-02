import { html, nothing } from "lit";
import type { OpenModel } from "../../open/open-model";
import type { PartRef } from "../../open/part-membership";
import { partKey } from "../../open/part-placements";
import type { Item } from "../../open/worker-side";
import { type MaterialTarget, materialAccess, openMaterials } from "../../settings/material-editor";
import { MaterialDialogs } from "./material-dialogs";
import { partName } from "./part-dialogs";
import type { Selection } from "./process-scope";

interface Part {
  readonly ref: PartRef;
  readonly name: string;
}

export class FilamentControls {
  readonly #dialogs: MaterialDialogs;
  #visit: object = {};
  #failed = false;

  constructor(
    host: HTMLElement,
    private readonly model: OpenModel,
    private readonly target: () => MaterialTarget | undefined,
    private readonly update: () => void,
  ) {
    this.#dialogs = new MaterialDialogs(host);
  }

  close() {
    this.#visit = {};
    this.#failed = false;
    this.#dialogs.close();
  }

  #open = (part?: Part) => (event: Event) => {
    const opener = event.currentTarget;
    const target = this.target();
    if (!target || !(opener instanceof HTMLElement)) return;
    this.close();
    const visit = this.#visit;
    const current = () => this.#visit === visit && this.target()?.offer === target.offer;
    void openMaterials(this.model, target, current)
      .catch(() => undefined)
      .then((result) => {
        if (!current()) return;
        if (!result) {
          this.#failed = true;
          this.update();
          return;
        }
        if (!part) return this.#dialogs.route(opener, result.editor);
        const slot = result.assignments.get(partKey(part.ref));
        if (slot !== undefined) this.#dialogs.assign(opener, result.editor, part.ref, part.name, slot);
      });
  };

  setup() {
    const target = this.target();
    if (!target) return nothing;
    if (!materialAccess(this.model, target))
      return html`<p role="status">Material routing is unavailable for this build. Saved assignments are kept.</p>`;
    return html`<button type="button" class="chip" aria-haspopup="dialog" @click=${this.#open()}>Material routing</button>
      ${this.#failed ? html`<span role="alert">Couldn’t verify this plate’s filaments. Reopen material routing.</span>` : nothing}`;
  }

  paint(selection: Selection) {
    const target = this.target();
    if (!target || !materialAccess(this.model, target)) return nothing;
    const part = selection?.part && { ref: selection.part, name: selection.selectionTitle };
    return html`<button type="button" class="chip" ?disabled=${!part} aria-haspopup="dialog" @click=${this.#open(part)}>Paint · Color</button>`;
  }

  rows() {
    const target = this.target();
    if (!target || !materialAccess(this.model, target)) return;
    return (item: Item) => this.#row(item, target);
  }

  #row(item: Item, target: MaterialTarget) {
    if (!item.ref || !item.printable) return nothing;
    const slot = this.model.plans.assigned(target.plate, item.ref) ?? item.filament ?? 0;
    const name = partName(item);
    const label = target.offer.native.profiles.filaments[slot]?.id ?? "Not available";
    return html`<button type="button" class="chip" aria-label=${`Assign filament to ${name}`} aria-haspopup="dialog"
      @click=${this.#open({ ref: item.ref, name })}>${slot + 1} · ${label}</button>`;
  }
}
