import { html, nothing } from "lit";
import type { ArrangeProposal } from "../../open/arrange-projection";
import type { EditorPlateId } from "../../open/editor-document";
import type { OverflowOffers } from "../../open/model-overflow";
import type { OpenModel } from "../../open/open-model";
import { referenceVolume, type ValidationVolume } from "../../physical-target/reference-volume";
import { type PhysicalTargetSelection, targetVolume } from "../../physical-target/selection";
import { PartDialog } from "./part-dialog-host";
import { partName } from "./part-dialogs";
import { plateLabel } from "./server-slice";

type Plate = { readonly id: EditorPlateId; readonly number: number };
type Unplaced = ArrangeProposal["unplaced"];
type Offers = Extract<OverflowOffers, { status: "ready" }>;
type Destination = Offers["fresh"];
type Moved = (to: Plate, allocated: boolean) => void;

export function unplacedNames(parts: Unplaced) {
  const names = parts.slice(0, 3).map(({ name, part }) => partName({ name, index: part.index, ref: part }));
  const listed = new Intl.ListFormat("en", { style: "long", type: "conjunction" }).format(names);
  return parts.length > names.length ? `${listed} and ${parts.length - names.length} more` : listed;
}

/** Overflow inherits the volume used by the Arrange result, not a second fit rule. */
export function arrangeBed(setup: PhysicalTargetSelection | null) {
  return { setup, volume: setup ? targetVolume(setup.modelId) : referenceVolume };
}

function volumeLabel({ kind, name, volume: { outlineMm } }: ValidationVolume) {
  const x = outlineMm.map(([x]) => x);
  const y = outlineMm.map(([, y]) => y);
  return `${kind === "reference" ? "Reference only" : "Selected printer"} · ${name} · ${Math.max(...x) - Math.min(...x)} × ${Math.max(...y) - Math.min(...y)} mm`;
}

export function referenceLabel() {
  return volumeLabel(referenceVolume);
}

export function arrangeVolumeCaption(volume: ValidationVolume) {
  return html`<p class="slicer-page-caption slicer-page-arrange-line" data-arrange-volume=${volume.kind}>
    ${volumeLabel(volume)}</p>`;
}

const question = "Move unplaced parts?";
const nothingMoved = "No plate has been added and no part has moved.";

/** The action buttons are confirmation of a verified layout, not a request to run Arrange again. */
export class ArrangeOverflow {
  readonly #dialog: PartDialog;
  #loading: AbortController | undefined;

  constructor(
    host: HTMLElement,
    private readonly model: OpenModel,
  ) {
    this.#dialog = new PartDialog(host, this.close);
  }

  close = () => {
    this.#loading?.abort();
    this.#loading = undefined;
    if (this.#dialog.element.open) this.#dialog.close();
  };

  async open(plate: Plate, parts: Unplaced, volume: ValidationVolume, event: Event, moved: Moved) {
    if (this.#loading) return;
    const loading = new AbortController();
    const stamp = this.model.editStamp;
    this.#loading = loading;
    this.#dialog.show(
      question,
      html`
      <h2 class="slicer-page-name">${question}</h2>
      <p role="status">Checking build-plate fit…</p>
      ${arrangeVolumeCaption(volume)}
      <button type="button" data-action="secondary" @click=${this.close} autofocus>Cancel</button>`,
      event,
    );
    const offers = await this.model.parts
      .overflow(
        plate.id,
        parts.map(({ part }) => part),
        this.model.plates.map(({ id }) => id),
        volume.volume,
        loading.signal,
      )
      .catch(() => ({ status: "unavailable" }) as const);
    if (loading.signal.aborted) return;
    if (stamp !== this.model.editStamp || offers.status === "unavailable") return this.#unavailable();
    if (offers.status === "ready") return this.#review(plate, parts, volume, offers, moved);
    return this.#failed(
      "Couldn’t fit the parts on an empty plate",
      "Slicer couldn’t find room for these parts together.",
      volume,
    );
  }

  #review(plate: Plate, parts: Unplaced, volume: ValidationVolume, offers: Offers, moved: Moved) {
    const existing = this.model.plates.find(({ id }) => id === offers.existing?.plate);
    const apply = (destination: Destination) => {
      // The verified destination is bound to the same document edit stamp as its search.
      const to = destination.apply();
      if (!to) return this.#unavailable();
      this.#dialog.opener = undefined;
      this.close();
      const plate = this.model.plates.find(({ id }) => id === to);
      if (plate) moved(plate, destination.plate === null);
    };
    return this.#dialog.show(
      question,
      html`
      <h2 class="slicer-page-name">${question}</h2>
      <p class="slicer-page-caption">Move ${unplacedNames(parts)} from ${plateLabel(plate.number)}.</p>
      ${arrangeVolumeCaption(volume)}
      <p class="slicer-page-caption">Locked plates and plates that can’t fit the move are not offered.</p>
      <div class="slicer-page-plate-dialog-actions">
        ${
          existing && offers.existing
            ? html`<button type="button" data-action="primary"
          @click=${() => offers.existing && apply(offers.existing)}>Move to ${plateLabel(existing.number)}</button>`
            : nothing
        }
        <button type="button" data-action=${existing ? "secondary" : "primary"}
          @click=${() => apply(offers.fresh)}>Add plate and move</button>
        <button type="button" data-action="secondary" @click=${this.close} autofocus>Cancel</button>
      </div>`,
    );
  }

  #unavailable() {
    this.#failed(
      "Move unavailable",
      "The document changed or the plate geometry couldn’t be checked. Run Arrange again to refresh the proposal.",
    );
  }

  #failed(title: string, detail: string, volume?: ValidationVolume) {
    this.#dialog.show(
      title,
      html`
      <h2 class="slicer-page-name">${title}</h2>
      <p class="slicer-page-caption">${detail} ${nothingMoved}</p>
      ${volume ? arrangeVolumeCaption(volume) : nothing}
      <button type="button" data-action="secondary" @click=${this.close} autofocus>Back</button>`,
    );
  }
}
