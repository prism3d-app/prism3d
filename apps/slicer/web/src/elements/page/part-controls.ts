import type { SavedRevision } from "@prism3d/shared/library";
import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, nothing, render, type TemplateResult } from "lit";
import type { RemovePart } from "../../open/edited-membership";
import type { EditorPlateId } from "../../open/editor-document";
import type { StagePartMove } from "../../open/editor-move";
import type { LibraryModel } from "../../open/library";
import type { OpenModel } from "../../open/open-model";
import type { PartRef } from "../../open/part-membership";
import type { PartStage } from "../../open/part-sources";
import type { Item } from "../../open/worker-side";
import { LibraryChoice } from "./library-choice";
import { noticeRows } from "./notices";
import {
  addPartOptions,
  intakeMessage,
  modelAccept,
  movePartOptions,
  type PlateChoice as Plate,
  partActions,
  partFileChoice,
  partName,
  partRefusal,
} from "./part-dialogs";
import { confirmPlateMove, moveRefusal } from "./part-move-dialog";
import { PlacementControls } from "./placement-controls";

interface Move {
  readonly from: Plate;
  readonly part: Item;
  readonly stage: StagePartMove;
}

export function platePartControls(
  host: HTMLElement,
  runtime: BrowserRuntime,
  model: OpenModel,
  update: () => void,
  show: (plate: EditorPlateId) => void,
) {
  return new PartControls(host, runtime, model, show, new PlacementControls(model.parts.placement, update));
}

interface DocumentParts {
  readonly plates: readonly Plate[];
  readonly parts: {
    accepts(plate: EditorPlateId): boolean;
    beginMove(from: EditorPlateId, part: PartRef): StagePartMove | undefined;
    edit(edit: RemovePart): boolean;
    stage(plate: EditorPlateId, source: File | LibraryModel, cancel: AbortSignal): Promise<PartStage>;
  };
}

/** Dialog state only. A staged file or unconfirmed move never changes the document. */
export class PartControls {
  readonly #dialog: HTMLDialogElement;
  readonly #library = new LibraryChoice(partFileChoice);
  #opener: HTMLElement | undefined;
  #loading: AbortController | undefined;
  #drag: (Move & { readonly opener: HTMLElement | null }) | undefined;

  constructor(
    private readonly host: HTMLElement,
    private readonly runtime: BrowserRuntime,
    private readonly model: DocumentParts,
    private readonly showDestination: (plate: EditorPlateId) => void = () => {},
    readonly placement?: PlacementControls,
  ) {
    this.#dialog = host.ownerDocument.createElement("dialog");
    this.#dialog.className = "slicer-page-plate-dialog";
    this.#dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      this.close();
    });
  }

  close = () => {
    this.#drag = undefined;
    this.#loading?.abort();
    this.#loading = undefined;
    this.#library.clear();
    this.#dialog.close();
    this.#dialog.remove();
    render(nothing, this.#dialog);
    this.#opener?.focus();
    this.#opener = undefined;
  };

  #show(label: string, content: TemplateResult, event?: Event) {
    if (event?.currentTarget instanceof HTMLElement) this.#opener = event.currentTarget;
    this.#dialog.setAttribute("aria-label", label);
    render(content, this.#dialog);
    if (!this.#dialog.open) {
      this.host.append(this.#dialog);
      this.#dialog.showModal();
    }
    this.#dialog.querySelector<HTMLElement>("[autofocus]")?.focus();
  }

  add(plate: Plate | undefined) {
    return plate && this.model.parts.accepts(plate.id)
      ? html`<button type="button" class="chip" aria-label="Add part" @click=${(event: Event) => this.#add(plate, event)}>+ Part</button>`
      : nothing;
  }

  #add(plate: Plate, event: Event) {
    const choose = this.runtime.apiBase("projects") ? () => this.#chooseLibrary(plate) : undefined;
    const device = () => this.#dialog.querySelector("input")?.click();
    this.#show(
      "Add part",
      html`${addPartOptions(plate, device, choose, this.close)}
      <input hidden type="file" aria-label="Part file" accept=${modelAccept}
        @change=${({ currentTarget }: Event) => {
          const file = currentTarget instanceof HTMLInputElement ? currentTarget.files?.[0] : undefined;
          if (file) void this.#read(plate, file);
        }}>`,
      event,
    );
  }

  #chooseLibrary(plate: Plate) {
    const draw = () =>
      this.#show(
        "Add from Library",
        this.#library.render(
          this.close,
          () => this.#chooseLibrary(plate),
          (event) => {
            const saved = this.#library.chosen(event, this.runtime);
            if (saved) this.#readLibrary(plate, saved);
          },
        ),
      );
    void this.#library.show(this.runtime, draw);
  }

  #readLibrary(plate: Plate, saved: SavedRevision) {
    this.#library.clear();
    void this.#read(plate, { saved, runtime: this.runtime, session: this.runtime.session });
  }

  async #read(plate: Plate, source: File | LibraryModel) {
    if (this.#loading) return;
    const load = new AbortController();
    this.#loading = load;
    const name = source instanceof File ? source.name : source.saved.fileName;
    this.#show(
      "Reading parts",
      html`
      <h2 class="slicer-page-name">Reading <bdi>${name}</bdi>…</h2>
      <progress aria-label="Reading parts"></progress>
      <button type="button" data-action="secondary" @click=${this.close} autofocus>Cancel</button>`,
    );
    const staged = await this.model.parts
      .stage(plate.id, source, load.signal)
      .catch(() => ({ status: "failed" }) as const);
    if (load.signal.aborted) return;
    if (!("accept" in staged) || !staged.accept) return this.#refused(staged.status);
    const accept = () => (staged.accept() ? this.close() : this.#refused("unplaced"));
    if (!staged.warnings.length) return accept();
    this.#show(
      "Review imported parts",
      html`
      <h2 class="slicer-page-name">Review imported parts</h2>
      <p class="slicer-page-caption"><bdi>${name}</bdi> · ${staged.count} ${staged.count === 1 ? "part" : "parts"}</p>
      <ul class="slicer-page-warning-list">${noticeRows(staged.warnings)}</ul>
      <div class="slicer-page-plate-dialog-actions">
        <button type="button" data-action="primary" @click=${accept}>Continue with warnings</button>
        <button type="button" data-action="secondary" @click=${this.close} autofocus>Cancel</button>
      </div>`,
    );
  }

  #refused(status: string) {
    this.#show("Parts not added", partRefusal("Parts not added", intakeMessage(status), this.close));
  }

  row(plate: Plate, part: Item & { readonly ref?: PartRef }) {
    const ref = part.ref;
    if (!ref) return nothing;
    return html`<button type="button" class="chip slicer-page-part-more" aria-label=${`Actions for ${partName(part)}`}
      @click=${(event: Event) => this.#actions(plate, part, ref, event)}>⋯</button>`;
  }

  dragStart(plate: Plate, part: Item, event: DragEvent) {
    if (!event.dataTransfer) return;
    const move = this.#beginMove(plate, part);
    if (!move) return;
    const row = event.currentTarget;
    this.#drag = { ...move, opener: row instanceof HTMLElement ? row.querySelector("button") : null };
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("application/x-prism3d-part", "move");
  }

  dragEnd = () => {
    this.#drag = undefined;
  };

  #dropTarget(to: EditorPlateId) {
    return this.#drag && this.#drag.from.id !== to && this.model.parts.accepts(to) ? this.#drag : undefined;
  }

  #afterEdit(plate: Plate) {
    this.close();
    this.host.querySelector<HTMLElement>(`[data-plate-actions="${plate.id}"]`)?.focus();
  }

  dragOver(to: EditorPlateId, event: DragEvent) {
    if (!this.#dropTarget(to) || !event.dataTransfer) return;
    event.dataTransfer.dropEffect = "move";
    event.preventDefault();
  }

  drop(to: EditorPlateId, event: DragEvent) {
    const drag = this.#dropTarget(to);
    if (!drag) return;
    this.dragEnd();
    event.preventDefault();
    this.#move(drag, to, drag.opener);
  }

  #beginMove(from: Plate, part: Item): Move | undefined {
    const stage = part.ref && this.model.parts.beginMove(from.id, part.ref);
    return stage && { from, part, stage };
  }

  #move(move: Move, to: EditorPlateId | null, opener?: HTMLElement | null) {
    if (opener) this.#opener = opener;
    const staged = move.stage(to);
    const refuse = () => this.#show("Part not moved", moveRefusal(this.close));
    if (!staged) return refuse();
    const apply = () => {
      const destination = staged.apply();
      if (!destination) return refuse();
      if (staged.confirmation) {
        this.close();
        this.showDestination(destination);
      } else this.#afterEdit(move.from);
    };
    if (!staged.confirmation) return apply();
    const target = this.model.plates.find(({ id }) => id === to);
    const confirm = confirmPlateMove(staged.confirmation, move.part, move.from, target, apply, this.close);
    this.#show(confirm.title, confirm.content);
  }

  #actions(plate: Plate, part: Item, ref: PartRef, event: Event) {
    const move = this.#beginMove(plate, part);
    const destinations = this.model.plates.filter(({ id }) => id !== plate.id && this.model.parts.accepts(id));
    const choose = () => {
      if (!move) return;
      this.#show(
        "Move to another plate",
        movePartOptions(part, plate, destinations, (to) => this.#move(move, to), this.close),
      );
    };
    const remove = () => {
      this.model.parts.edit({ type: "remove-part", from: plate.id, part: ref });
      this.#afterEdit(plate);
    };
    const canMove = !!move && (destinations.length > 0 || plate.locked);
    this.#show(`Actions for ${partName(part)}`, partActions(part, canMove, choose, remove, this.close), event);
  }
}
