import { html, render } from "lit";
import { type EditorPlateId, MAX_PLATE_NAME } from "../../open/editor-document";
import type { OpenModel } from "../../open/open-model";
import { partCount } from "./notices";
import { RowMenu } from "./row-menu";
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

/** View state only. The open model supplies all edits and both history actions. */
export class PlateCommands {
  readonly menus = new RowMenu();
  #dialog: HTMLDialogElement | undefined;
  #focus: EditorPlateId | undefined;

  constructor(
    private readonly host: HTMLElement,
    private readonly model: OpenModel,
    private readonly select: (plate: EditorPlateId) => void,
    private readonly selected: () => EditorPlateId | undefined,
  ) {}

  updated() {
    this.menus.updated();
    if (!this.#focus) return;
    this.host.querySelector<HTMLElement>(`[data-plate-actions="${this.#focus}"]`)?.focus();
    this.#focus = undefined;
  }

  close() {
    this.menus.close();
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
    if (this.menus.escape(event)) return true;
    const type = historyKey(event);
    if (!type) return false;
    event.preventDefault();
    this.model.command({ type });
    return true;
  }

  menu(plate: Plate, index: number, count: number) {
    const { id, items, locked } = plate;
    const label = plateLabel(plate.number);
    return this.menus.render(`${label} actions`, id, () => [
      this.menus.item("Rename", () => this.#rename(plate)),
      this.menus.item("Move up", index > 0 ? () => this.#move(id, -1) : undefined),
      this.menus.item("Move down", index < count - 1 ? () => this.#move(id, 1) : undefined),
      this.menus.item(locked ? "Unlock" : "Lock", () => this.#lock(id, !locked)),
      this.menus.item(items ? "Delete" : "Delete empty plate", count > 1 ? () => this.#delete(plate) : undefined, true),
    ]);
  }

  #move(plate: EditorPlateId, direction: Move) {
    const index = this.model.plates.findIndex(({ id }) => id === plate);
    if (index < 0) return;
    if (this.model.command({ type: "reorder-plate", plate, index: index + direction })) this.#focus = plate;
  }

  #lock(plate: EditorPlateId, locked: boolean) {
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
    this.menus.close();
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
