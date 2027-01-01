import { html, nothing } from "lit";
import type { ArrangeProposal } from "../../open/arrange-projection";
import type { EditorPlateId } from "../../open/editor-document";
import type { OverflowOffers } from "../../open/model-overflow";
import type { OpenModel } from "../../open/open-model";
import { referenceVolume } from "../../physical-target/reference-volume";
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

export function referenceLabel() {
  const { outlineMm } = referenceVolume.volume;
  const x = outlineMm.map(([x]) => x);
  const y = outlineMm.map(([, y]) => y);
  return `Reference only · ${referenceVolume.name} · ${Math.max(...x) - Math.min(...x)} × ${Math.max(...y) - Math.min(...y)} mm`;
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

  async open(plate: Plate, parts: Unplaced, event: Event, moved: Moved) {
    if (this.#loading) return;
    const loading = new AbortController();
    this.#loading = loading;
    this.#dialog.show(
      question,
      html`
      <h2 class="slicer-page-name">${question}</h2>
      <p role="status">Checking reference-bed fit…</p>
      <button type="button" data-action="secondary" @click=${this.close} autofocus>Cancel</button>`,
      event,
    );
    const offers = await this.model.parts
      .overflow(
        plate.id,
        parts.map(({ part }) => part),
        this.model.plates.map(({ id }) => id),
        referenceVolume.volume,
        loading.signal,
      )
      .catch(() => ({ status: "unavailable" }) as const);
    if (loading.signal.aborted) return;
    if (offers.status !== "ready") return this.#failed(offers.status);
    this.#review(plate, parts, offers, moved);
  }

  #review(plate: Plate, parts: Unplaced, offers: Offers, moved: Moved) {
    const existing = this.model.plates.find(({ id }) => id === offers.existing?.plate);
    const apply = (destination: Destination) => {
      const to = destination.apply();
      if (!to) return this.#failed("unavailable");
      this.#dialog.opener = undefined;
      this.close();
      const plate = this.model.plates.find(({ id }) => id === to);
      if (plate) moved(plate, destination.plate === null);
    };
    return this.#dialog.show(
      question,
      html`
      <h2 class="slicer-page-name">${question}</h2>
      <p class="slicer-page-caption">Move ${unplacedNames(parts)} from ${plateLabel(plate.number)}.
        ${referenceLabel()}. This does not verify fit on a printer.</p>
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

  #failed(status: "no-fit" | "unavailable") {
    const title = status === "no-fit" ? "Couldn’t fit the parts on an empty plate" : "Move unavailable";
    const detail =
      status === "no-fit"
        ? "Slicer couldn’t find room for these parts together on the reference plate."
        : "The plate changed or its geometry couldn’t be checked. Run Arrange again to refresh the proposal.";
    this.#dialog.show(
      title,
      html`
      <h2 class="slicer-page-name">${title}</h2>
      <p class="slicer-page-caption">${detail} ${nothingMoved}</p>
      <p class="slicer-page-caption">${referenceLabel()}</p>
      <button type="button" data-action="secondary" @click=${this.close} autofocus>Back</button>`,
    );
  }
}
