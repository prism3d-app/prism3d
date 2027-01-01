import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, render } from "lit";
import { type EditorPlateId, MAX_PLATE_NAME } from "../../open/editor-document";
import { canEditLibrary } from "../../open/library-editing";
import { currentLibraryRevision } from "../../open/library-save";
import type { OpenModel } from "../../open/open-model";
import { discardPrompt, discardTitle, documentActions, historyKey } from "./document-actions";
import { partCount } from "./notices";
import { RowMenu } from "./row-menu";
import { LibraryRevisionDialog } from "./save-library-dialog";
import { plateLabel } from "./server-slice";
import "./plate-commands.css";

type Plate = OpenModel["plates"][number];
type Move = -1 | 1;

/** View state only. The open model supplies all edits and both history actions. */
export class PlateCommands {
  readonly menus = new RowMenu();
  #dialog: HTMLDialogElement | undefined;
  #focus: EditorPlateId | undefined;
  readonly #librarySave: LibraryRevisionDialog;

  constructor(
    private readonly host: HTMLElement,
    private readonly runtime: BrowserRuntime,
    private readonly model: OpenModel,
    private readonly select: (plate: EditorPlateId) => void,
    private readonly selected: () => EditorPlateId | undefined,
  ) {
    this.#librarySave = new LibraryRevisionDialog(host);
  }

  updated() {
    this.menus.updated();
    if (!this.#dialog?.isConnected) this.#dialog = undefined;
    if (!this.#focus) return;
    this.host.querySelector<HTMLElement>(`[data-plate-actions="${this.#focus}"]`)?.focus();
    this.#focus = undefined;
  }

  close() {
    this.menus.close();
    this.#librarySave.close();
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

  documentActions() {
    return html`${documentActions(this.model, this.#discard)}${this.#librarySave.action(this.runtime, this.model)}`;
  }

  get readOnly() {
    return !canEditLibrary(this.model);
  }

  #discard = ({ currentTarget }: Event) => {
    if (!(currentTarget instanceof HTMLButtonElement)) return;
    const bar = currentTarget.closest(".slicer-page-bar");
    if (!(bar instanceof HTMLElement)) return;
    const discard = this.model.stageDiscard();
    if (!discard) return;
    this.#modal(
      discardTitle,
      (cancel) =>
        discardPrompt(this.model, currentLibraryRevision(this.model, this.runtime)?.revision, cancel, discard),
      () => currentTarget,
      bar,
    );
  };

  key(event: KeyboardEvent) {
    if (this.menus.escape(event)) return true;
    const type = historyKey(event);
    if (!type) return false;
    event.preventDefault();
    this.menus.close();
    this.model.command({ type });
    return true;
  }

  menu(plate: Plate, index: number, count: number, fill?: (opener: HTMLElement) => void) {
    if (this.readOnly) return html``;
    const { id, items, locked } = plate;
    const label = plateLabel(plate.number);
    return this.menus.render(`${label} actions`, id, () => [
      ...(fill && this.selected() === id ? [this.menus.item("Fill the bed…", fill)] : []),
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
      "Rename plate",
      (cancel) => html`<form class="slicer-page-plate-form" @submit=${(event: SubmitEvent) => {
        event.preventDefault();
        if (!(event.currentTarget instanceof HTMLFormElement)) return;
        const name = new FormData(event.currentTarget).get("name");
        if (typeof name !== "string" || !name.trim()) return;
        if (cancel()) this.model.command({ type: "rename-plate", plate: plate.id, name });
      }}>
      <h2 class="slicer-page-name">Rename plate</h2>
      <label class="slicer-page-plate-input">Plate name <input name="name" required pattern=".*\\S.*"
        maxlength=${MAX_PLATE_NAME} .value=${plate.name ?? ""} autofocus></label>
      <p class="slicer-page-caption">Only the plate name changes.</p>
      <div class="slicer-page-plate-dialog-actions"><button type="submit" data-action="primary">Rename</button>
      <button type="button" data-action="secondary" @click=${cancel}>Cancel</button></div>
    </form>`,
      () => this.#plateOpener(plate.id),
    );
  }

  #delete(plate: Plate) {
    if (!plate.items) return this.#remove(plate.id);
    const title = `Delete ${plate.name ?? plateLabel(plate.number)}?`;
    this.#modal(
      title,
      (cancel) => html`
      <h2 class="slicer-page-name">${title}</h2>
      <p class="slicer-page-caption">This plate contains ${partCount(plate.items)}. Deleting it removes those parts from this open file. Other plates stay unchanged.</p>
      <div class="slicer-page-plate-dialog-actions"><button type="button" data-action="primary" @click=${cancel} autofocus>Cancel</button>
      <button type="button" data-action="secondary" @click=${() => {
        if (cancel()) this.#remove(plate.id);
      }}>Delete plate</button></div>`,
      () => this.#plateOpener(plate.id),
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

  #plateOpener(plate: EditorPlateId) {
    return this.host.querySelector<HTMLElement>(`[data-plate-actions="${plate}"]`);
  }

  #modal(
    label: string,
    content: (cancel: () => boolean) => ReturnType<typeof html>,
    opener: () => HTMLElement | null,
    parent = this.host,
  ) {
    if (this.#dialog?.isConnected) return;
    this.menus.close();
    const dialog = this.host.ownerDocument.createElement("dialog");
    dialog.className = "slicer-page-plate-dialog";
    dialog.setAttribute("aria-label", label);
    const cancel = () => {
      if (this.#dialog !== dialog || !dialog.isConnected) return false;
      this.#dialog = undefined;
      dialog.close();
      dialog.remove();
      opener()?.focus();
      return true;
    };
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      cancel();
    });
    render(content(cancel), dialog);
    this.#dialog = dialog;
    parent.append(dialog);
    dialog.showModal();
  }
}
