import { html } from "lit";
import type { EditorPlateId } from "../../open/editor-document";
import type { CopyDraft, CopySession } from "../../open/model-copy";
import type { PartDialog } from "./part-dialog-host";
import { partName, partRefusal } from "./part-dialogs";
import type { PlacementControls } from "./placement-controls";
import { placementIcon } from "./placement-icons";

function copyCount(input: Event) {
  const field = input.currentTarget;
  return field instanceof HTMLInputElement ? field.valueAsNumber : NaN;
}

function countMessage(count: number, max: number, selected: number, existing: number, draft: CopyDraft | undefined) {
  if (!draft) {
    return Number.isInteger(count) && count >= 1 && count <= max
      ? "These copies exceed the preview limit."
      : `Enter a whole number from 1 to ${max}.`;
  }
  const total = selected * count;
  return `${total} new ${total === 1 ? "part" : "parts"}. ${existing + total} parts after copying.`;
}

function clearance(draft: CopyDraft | undefined) {
  if (!draft) return "";
  const note = draft.possibleOverlap
    ? "Copies may overlap another part. Check clearance before slicing."
    : "Print clearance has not been checked.";
  return html`<p class="slicer-page-caption slicer-page-copy-caption">${note}</p>`;
}

export class PartCopyControls {
  #copy: { readonly session: CopySession; readonly draft: CopyDraft } | undefined;

  constructor(private readonly update: () => void) {}

  get draft() {
    return this.#copy?.session.current() ? this.#copy.draft : undefined;
  }

  clear() {
    if (!this.#copy) return;
    this.#copy = undefined;
    this.update();
  }

  button(
    placement: PlacementControls | undefined,
    plate: { id: EditorPlateId; items: number },
    dialog: PartDialog,
    close: () => void,
    committed: () => void,
  ) {
    const duplicate = (event: Event) => {
      const session = placement?.copy(plate.id);
      if (!session) return;
      if (event.currentTarget instanceof HTMLElement) dialog.opener = event.currentTarget;
      this.open(session, plate.items, dialog, close, committed);
    };
    return html`<button type="button" class="chip slicer-page-placement-toggle" data-duplicate-parts
      ?disabled=${!placement?.canDuplicate} @click=${duplicate}>${placementIcon("duplicate")}<span>Duplicate…</span></button>`;
  }

  open(session: CopySession, plateItems: number, dialog: PartDialog, close: () => void, committed = close) {
    const { selected, max } = session;
    const names = selected.slice(0, 2).map(({ name, part }) => partName({ name, index: part.index, ref: part }));
    const description = names.join(", ") + (selected.length > names.length ? ", …" : "");
    const refuse = () => {
      this.clear();
      dialog.show(
        "Parts not copied",
        partRefusal("Parts not copied", "The selected parts are no longer available at these positions.", close),
      );
    };
    const show = (count: number) => {
      if (!session.current()) return refuse();
      const draft = session.preview(count);
      this.#copy = draft ? { session, draft } : undefined;
      const submit = (event: SubmitEvent) => {
        event.preventDefault();
        if (draft) (draft.apply() ? committed : refuse)();
      };
      dialog.show(
        "Copy parts",
        html`<form class="slicer-page-plate-form slicer-page-copy-form" data-copy-parts @submit=${submit}>
          <h2 class="slicer-page-name">Copy parts</h2>
          <p class="slicer-page-caption slicer-page-copy-caption">${selected.length} selected · <bdi>${description}</bdi></p>
          <label class="slicer-page-plate-input">Copies of each
            <input type="number" data-field min="1" max=${max} step="1" value="1" required autofocus
              aria-describedby="slicer-copy-count" @input=${(event: Event) => show(copyCount(event))} />
          </label>
          <p class="slicer-page-caption slicer-page-copy-caption" id="slicer-copy-count" role="status">
            ${countMessage(count, max, selected.length, plateItems, draft)}</p>
          ${clearance(draft)}
          <div class="slicer-page-plate-dialog-actions">
            <button type="submit" data-action="primary" ?disabled=${!draft}>Copy</button>
            <button type="button" data-action="secondary" @click=${close}>Cancel</button>
          </div>
        </form>`,
      );
      this.update();
    };
    show(1);
  }
}
