import type { SavedRevision } from "@prism3d/shared/library";
import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, nothing, render, type TemplateResult } from "lit";
import type { PartMoveOrRemoval } from "../../open/edited-membership";
import type { EditorPlateId } from "../../open/editor-document";
import type { LibraryModel } from "../../open/library";
import type { OpenModel } from "../../open/open-model";
import type { PartRef } from "../../open/part-membership";
import type { PartStage } from "../../open/part-sources";
import type { Item } from "../../open/worker-side";
import { LibraryChoice } from "./library-choice";
import { noticeRows } from "./notices";
import { addPartOptions, modelAccept, movePartOptions, partFileChoice, partName } from "./part-dialogs";
import { PlacementControls } from "./placement-controls";

type Plate = { readonly id: EditorPlateId; readonly number: number; readonly name: string | null };

export function platePartControls(host: HTMLElement, runtime: BrowserRuntime, model: OpenModel, update: () => void) {
  return new PartControls(host, runtime, model, new PlacementControls(model.parts.placement, update));
}

interface DocumentParts {
  readonly plates: readonly Plate[];
  readonly parts: {
    accepts(plate: EditorPlateId): boolean;
    edit(edit: PartMoveOrRemoval): boolean;
    stage(plate: EditorPlateId, source: File | LibraryModel, cancel: AbortSignal): Promise<PartStage>;
  };
}

const capacity = "This file or the combined model exceeds what Slicer can hold.";

function message(status: string) {
  switch (status) {
    case "too-large":
    case "capacity":
      return capacity;
    case "unplaced":
      return "Slicer couldn’t determine the part positions in this file.";
    case "library-access":
      return "You no longer have access to this Library revision.";
    default:
      return "Slicer couldn’t add parts from this file.";
  }
}

/** Dialog state only. A staged file or unconfirmed move never changes the document. */
export class PartControls {
  readonly #dialog: HTMLDialogElement;
  readonly #library = new LibraryChoice(partFileChoice);
  #opener: HTMLElement | undefined;
  #loading: AbortController | undefined;
  #drag: { from: EditorPlateId; part: PartRef } | undefined;

  constructor(
    private readonly host: HTMLElement,
    private readonly runtime: BrowserRuntime,
    private readonly model: DocumentParts,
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
    this.#show(
      "Parts not added",
      html`
      <h2 class="slicer-page-name">Parts not added</h2>
      <p class="slicer-page-caption" role="alert">${message(status)}</p>
      <button type="button" data-action="primary" @click=${this.close} autofocus>Back to plate</button>`,
    );
  }

  row(plate: Plate, part: Item & { readonly ref?: PartRef }) {
    const ref = part.ref;
    if (!ref) return nothing;
    return html`<button type="button" class="chip slicer-page-part-more" aria-label=${`Actions for ${partName(part)}`}
      @click=${(event: Event) => this.#actions(plate, part, ref, event)}>⋯</button>`;
  }

  dragStart(from: EditorPlateId, part: PartRef | undefined, event: DragEvent) {
    if (!part || !event.dataTransfer) return;
    this.#drag = { from, part };
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("application/x-prism3d-part", "move");
  }

  dragEnd = () => {
    this.#drag = undefined;
  };

  #dropTarget(to: EditorPlateId) {
    return this.#drag && this.#drag.from !== to && this.model.parts.accepts(to) ? this.#drag : undefined;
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
    this.model.parts.edit({ type: "move-part", ...drag, to });
  }

  #actions(plate: Plate, part: Item, ref: PartRef, event: Event) {
    const destinations = this.model.plates.filter(({ id }) => id !== plate.id && this.model.parts.accepts(id));
    const move = () =>
      this.#show(
        "Move to another plate",
        movePartOptions(
          part,
          plate,
          destinations,
          (to) => {
            if (this.model.parts.edit({ type: "move-part", from: plate.id, to, part: ref })) this.#afterEdit(plate);
            else this.#refused("unplaced");
          },
          this.close,
        ),
      );
    this.#show(
      `Actions for ${partName(part)}`,
      html`
      <h2 class="slicer-page-name"><bdi>${partName(part)}</bdi></h2>
      <button type="button" data-action="secondary" ?disabled=${!destinations.length} @click=${move}>Move to another plate…</button>
      <button type="button" data-action="secondary" @click=${() => {
        this.model.parts.edit({ type: "remove-part", from: plate.id, part: ref });
        this.#afterEdit(plate);
      }}>Remove part</button>
      <button type="button" data-action="secondary" @click=${this.close} autofocus>Cancel</button>`,
      event,
    );
  }
}
