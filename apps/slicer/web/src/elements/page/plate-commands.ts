import { html, render } from "lit";
import { type EditorPlateId, MAX_PLATE_NAME } from "../../open/editor-document";
import type { OpenModel } from "../../open/open-model";
import { partCount } from "./notices";
import { plateLabel } from "./server-slice";
import "./plate-commands.css";

type Plate = OpenModel["plates"][number];
type Move = -1 | 1;

function historyKey(event: KeyboardEvent) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey === event.metaKey) return;
  if (event.target instanceof Element && event.target.closest("input,textarea,select,[contenteditable]")) return;
  if (event.key.toLowerCase() !== "z") return;
  return event.shiftKey ? "redo" : "undo";
}

function focusItem(menu: HTMLElement, key: string, from: EventTarget | null) {
  const items = Array.from(menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
  const at = from instanceof HTMLButtonElement ? items.indexOf(from) : -1;
  const count = items.length;
  if (key === "Home") items[0]?.focus();
  if (key === "End") items.at(-1)?.focus();
  if (key === "ArrowDown") items[(at + 1) % count]?.focus();
  if (key === "ArrowUp") items[(at - 1 + count) % count]?.focus();
}

/** View state only. The open model supplies all edits and both history actions. */
export class PlateCommands {
  #menu: HTMLElement | undefined;
  #dialog: HTMLDialogElement | undefined;
  #focus: EditorPlateId | undefined;

  constructor(
    private readonly host: HTMLElement,
    private readonly model: OpenModel,
    private readonly select: (plate: EditorPlateId) => void,
    private readonly selected: () => EditorPlateId | undefined,
  ) {}

  updated() {
    if (!this.#menu?.isConnected) this.#menu = undefined;
    if (!this.#focus) return;
    this.host.querySelector<HTMLElement>(`[data-plate-actions="${this.#focus}"]`)?.focus();
    this.#focus = undefined;
  }

  close() {
    if (this.#menu?.isConnected) this.#menu.hidePopover();
    this.#menu = undefined;
    this.#dialog?.remove();
    this.#dialog = undefined;
  }

  add = () => {
    const index = this.model.plates.length;
    if (!this.model.command({ type: "insert-plate", index })) return;
    const added = this.model.plates[index];
    if (!added) return;
    this.select(added.id);
    this.#focus = added.id;
  };

  history() {
    const { undo, redo } = this.model.history;
    return html`<div class="slicer-page-plate-history" role="group" aria-label="Plate edit history">
      <button type="button" data-action="secondary" aria-disabled=${!undo} @click=${() => this.model.command({ type: "undo" })}>Undo</button>
      <button type="button" data-action="secondary" aria-disabled=${!redo} @click=${() => this.model.command({ type: "redo" })}>Redo</button>
    </div>`;
  }

  key(event: KeyboardEvent) {
    if (event.key === "Escape" && this.#menu) {
      event.preventDefault();
      this.#menu.hidePopover();
      return true;
    }
    const type = historyKey(event);
    if (!type) return false;
    event.preventDefault();
    this.model.command({ type });
    return true;
  }

  menu(plate: Plate, index: number, count: number) {
    const { id, items, locked } = plate;
    const label = plateLabel(plate.number);
    return html`<div class="slicer-page-plate-actions">
      <button type="button" class="chip slicer-page-plate-more" data-plate-actions=${id} aria-label=${`${label} actions`}
        aria-haspopup="menu" aria-expanded="false" @click=${this.#openMenu}>⋯</button>
      <div .popover=${"auto"} class="slicer-page-plate-menu" role="menu" aria-label=${`${label} actions`}
        @keydown=${this.#menuKey} @beforetoggle=${this.#menuToggle}>
        ${item("Rename", () => this.#rename(plate))}
        ${item("Move up", () => this.#move(id, -1), index === 0)}
        ${item("Move down", () => this.#move(id, 1), index === count - 1)}
        ${item(locked ? "Unlock" : "Lock", () => this.#lock(id, !locked))}
        ${item(items ? "Delete" : "Delete empty plate", () => this.#delete(plate), count === 1, true)}
      </div>
    </div>`;
  }

  #openMenu = ({ currentTarget }: Event) => {
    if (!(currentTarget instanceof HTMLElement)) return;
    const menu = currentTarget.nextElementSibling;
    if (!(menu instanceof HTMLElement)) return;
    if (menu === this.#menu) {
      menu.hidePopover();
      return;
    }
    const bounds = currentTarget.getBoundingClientRect();
    const panel = currentTarget.closest(".slicer-page-panel")?.getBoundingClientRect();
    menu.style.setProperty("--plate-menu-left", `${panel?.right ?? bounds.right}px`);
    menu.style.setProperty("--plate-menu-top", `${bounds.top}px`);
    this.#menu = menu;
    menu.showPopover();
    currentTarget.setAttribute("aria-expanded", "true");
    focusItem(menu, "Home", null);
  };

  #menuToggle = ({ currentTarget, newState }: ToggleEvent) => {
    if (!(currentTarget instanceof HTMLElement) || newState !== "closed") return;
    currentTarget.previousElementSibling?.setAttribute("aria-expanded", "false");
    if (this.#menu === currentTarget) this.#menu = undefined;
  };

  #menuKey = (event: KeyboardEvent) => {
    if (!(event.currentTarget instanceof HTMLElement)) return;
    if (event.key === "Tab") {
      event.currentTarget.hidePopover();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    focusItem(event.currentTarget, event.key, event.target);
  };

  #move(plate: EditorPlateId, direction: Move) {
    this.#menu?.hidePopover();
    const index = this.model.plates.findIndex(({ id }) => id === plate);
    if (index < 0) return;
    if (this.model.command({ type: "reorder-plate", plate, index: index + direction })) this.#focus = plate;
  }

  #lock(plate: EditorPlateId, locked: boolean) {
    this.#menu?.hidePopover();
    if (this.model.command({ type: "set-plate-lock", plate, locked })) this.#focus = plate;
  }

  #rename(plate: Plate) {
    this.#modal(
      plate,
      "Rename plate",
      (cancel) => html`<form class="slicer-page-plate-form" @submit=${(event: SubmitEvent) => {
        event.preventDefault();
        if (!(event.currentTarget instanceof HTMLFormElement)) return;
        const name = new FormData(event.currentTarget).get("name");
        if (typeof name !== "string" || !name.trim()) return;
        this.model.command({ type: "rename-plate", plate: plate.id, name });
        cancel();
      }}>
      <h2 class="slicer-page-name">Rename plate</h2>
      <label class="slicer-page-plate-input">Plate name <input name="name" required pattern=".*\\S.*"
        maxlength=${MAX_PLATE_NAME} .value=${plate.name ?? ""} autofocus></label>
      <p class="slicer-page-caption">Only the plate name changes.</p>
      <div class="slicer-page-plate-dialog-actions"><button type="submit" data-action="primary">Rename</button>
      <button type="button" data-action="secondary" @click=${cancel}>Cancel</button></div>
    </form>`,
    );
  }

  #delete(plate: Plate) {
    this.#menu?.hidePopover();
    if (!plate.items) return this.#remove(plate.id);
    const title = `Delete ${plate.name ?? plateLabel(plate.number)}?`;
    this.#modal(
      plate,
      title,
      (cancel) => html`
      <h2 class="slicer-page-name">${title}</h2>
      <p class="slicer-page-caption">This plate contains ${partCount(plate.items)}. Deleting it removes those parts from this open file. Other plates stay unchanged.</p>
      <div class="slicer-page-plate-dialog-actions"><button type="button" data-action="primary" @click=${cancel} autofocus>Cancel</button>
      <button type="button" data-action="secondary" @click=${() => {
        cancel();
        this.#remove(plate.id);
      }}>Delete plate</button></div>`,
    );
  }

  #remove(id: EditorPlateId) {
    const selected = this.selected();
    const index = this.model.plates.findIndex((plate) => plate.id === id);
    if (!this.model.command({ type: "remove-plate", plate: id })) return;
    const remaining = this.model.plates;
    const next = remaining.find((plate) => plate.id === selected) ?? remaining[Math.min(index, remaining.length - 1)];
    if (next) {
      this.select(next.id);
      this.#focus = next.id;
    }
  }

  #modal(plate: Plate, label: string, content: (cancel: () => void) => ReturnType<typeof html>) {
    if (this.#dialog) return;
    this.#menu?.hidePopover();
    const dialog = this.host.ownerDocument.createElement("dialog");
    dialog.className = "slicer-page-plate-dialog";
    dialog.setAttribute("aria-label", label);
    const cancel = () => {
      this.#dialog = undefined;
      dialog.close();
      dialog.remove();
      this.host.querySelector<HTMLElement>(`[data-plate-actions="${plate.id}"]`)?.focus();
    };
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      cancel();
    });
    render(content(cancel), dialog);
    this.#dialog = dialog;
    this.host.append(dialog);
    dialog.showModal();
  }
}

function item(label: string, act: () => void, disabled = false, danger = false) {
  return html`<button type="button" class="slicer-page-plate-menu-item" role="menuitem" tabindex="-1" ?disabled=${disabled}
    ?data-danger=${danger} @click=${act}>${label}</button>`;
}
