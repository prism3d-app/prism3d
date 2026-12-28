import { html, nothing, type ReactiveController } from "lit";
import type { DrawStore } from "../../open/drawing";
import { type Model, type Picked, wholeBody } from "../../select/parts";
import { shiftActivate } from "./activation";
import type { CadEditor } from "./editor";
import type { CadInspection } from "./inspection";
import { selectionNames } from "./selected";
import "./part-menu.css";

interface MenuPlace {
  readonly x: number;
  readonly y: number;
  readonly anchor: HTMLElement;
}

interface OpenMenu extends MenuPlace {
  readonly models: readonly Model[];
  readonly body: string;
  readonly hits: readonly Picked[];
}

const GAP = 8;
const isMenuKey = ({ key, shiftKey }: KeyboardEvent) => key === "ContextMenu" || (key === "F10" && shiftKey);

/** Positions the native popover where it fits, including above a pointer near the bottom. */
function position(menu: HTMLElement, { x, y }: MenuPlace) {
  const { clientWidth: width, clientHeight: height } = menu.ownerDocument.documentElement;
  const { offsetWidth, offsetHeight } = menu;
  menu.style.left = `${Math.max(GAP, Math.min(x, width - offsetWidth - GAP))}px`;
  const top = y + offsetHeight + GAP <= height ? y : y - offsetHeight;
  menu.style.top = `${Math.max(GAP, top)}px`;
}

/** The menu uses the same selection as the viewport and is dismissed when its geometry is replaced. */
export class PartMenu implements ReactiveController {
  #open: OpenMenu | undefined;
  #needsFocus = false;

  constructor(
    private readonly host: CadEditor,
    private readonly inspection: CadInspection,
  ) {
    host.addController(this);
  }

  get #element() {
    return this.host.querySelector<HTMLElement>(".cad-editor-part-menu");
  }

  get isOpen() {
    return this.#open !== undefined;
  }

  hostConnected() {
    this.host.ownerDocument.addEventListener("pointerdown", this.#outside, true);
  }

  hostDisconnected() {
    this.host.ownerDocument.removeEventListener("pointerdown", this.#outside, true);
    this.#open = undefined;
  }

  hostUpdated() {
    const { design } = this.host;
    const menu = this.#element;
    const open = this.#open;
    if (!menu || !open || !design) return;
    if (open.models !== design.drawing.selection.models) {
      this.close(false);
      return;
    }
    if (!this.#needsFocus) return;
    this.#needsFocus = false;
    menu.showPopover();
    position(menu, open);
    menu.querySelector("button")?.focus();
  }

  open(at: MenuPlace, hits: readonly Picked[], body: string) {
    const { design } = this.host;
    if (!design) return;
    const { selection } = design.drawing;
    this.#open = { ...at, models: selection.models, body, hits };
    this.#needsFocus = true;
    selection.point(undefined);
    this.host.requestUpdate();
  }

  /** A focused list button can reach the same body actions without a pointer. */
  fromList(event: MouseEvent | KeyboardEvent, part: Picked) {
    const anchor = event.currentTarget;
    if (!(anchor instanceof HTMLElement) || (event instanceof KeyboardEvent && !isMenuKey(event))) return;
    event.preventDefault();
    const bounds = anchor.getBoundingClientRect();
    const at =
      event instanceof KeyboardEvent ? { x: bounds.left, y: bounds.bottom } : { x: event.clientX, y: event.clientY };
    this.open({ ...at, anchor }, [part], part.body);
  }

  close(restoreFocus = true) {
    const open = this.#open;
    if (!open) return false;
    this.#open = undefined;
    this.#element?.hidePopover();
    if (restoreFocus) open.anchor.focus();
    this.host.requestUpdate();
    return true;
  }

  #outside = ({ target }: PointerEvent) => {
    if (this.#open && target instanceof Node && !this.#element?.contains(target)) this.close(false);
  };

  #key = (event: KeyboardEvent) => {
    const menu = this.#element;
    if (!menu) return;
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      this.close();
      return;
    }
    if (!(event.target instanceof HTMLButtonElement)) return;
    const items = [...menu.querySelectorAll("button")];
    const at = items.indexOf(event.target);
    const next = {
      ArrowDown: items[(at + 1) % items.length],
      ArrowUp: items.at(at - 1),
      Home: items[0],
      End: items.at(-1),
    };
    const item = Object.entries(next).find(([key]) => key === event.key)?.[1];
    if (!item) return;
    event.preventDefault();
    item.focus();
  };

  #action(label: string, run: (drawing: DrawStore, adds: boolean) => void, front = false) {
    const activate = (adds: boolean) => {
      const { design } = this.host;
      const open = this.#open;
      this.close();
      if (open && design?.drawing.selection.models === open.models) run(design.drawing, adds);
    };
    return html`<button class="cad-editor-menu-item" type="button" tabindex="-1" role="menuitem"
      ?data-front=${front} @click=${(event: MouseEvent) => activate(event.shiftKey)}
      @keydown=${(event: KeyboardEvent) => shiftActivate(event, () => activate(true))}>${label}</button>`;
  }

  render() {
    const open = this.#open;
    const { design } = this.host;
    if (!open || !design) return nothing;
    const { body, hits } = open;
    const { selection } = design.drawing;
    const { fullName } = selectionNames(design.shown, design.drawing);
    const choices = hits.filter(({ kind }) => selection.allows(kind));
    // Open on contextmenu, which Firefox and WebKit send before button release. An auto popover
    // would light-dismiss on that same release rather than wait for the next outside press.
    return html`<div class="cad-editor-part-menu" .popover=${"manual"} role="menu" aria-label="Model selection"
      @keydown=${this.#key}>
      ${
        selection.allows("body")
          ? this.#action("Select body", (drawing, adds) => drawing.selection.click(wholeBody(body), adds))
          : nothing
      }
      ${this.#action("Hide", (drawing) => drawing.setHidden(body, true))}
      ${this.#action("Show only this", (drawing) => drawing.showOnly(body))}
      ${this.inspection.canStartAt(hits[0]) ? this.#action("Section here", () => this.inspection.startAt(hits[0])) : nothing}
      ${
        choices.length
          ? html`<div class="cad-editor-menu-line" role="separator"></div>
              <div class="cad-editor-menu-label" role="presentation">Under the pointer</div>
              ${choices.map((part, index) =>
                this.#action(fullName(part), (drawing, adds) => drawing.selection.click(part, adds), index === 0),
              )}`
          : nothing
      }
    </div>`;
  }
}
