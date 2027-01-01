import { html, nothing, svg } from "lit";
import type { ArrangeProposal } from "../../open/arrange-projection";
import type { EditorPlateId } from "../../open/editor-document";
import type { ModelPlacement } from "../../open/model-placement";
import type { OpenModel } from "../../open/open-model";
import { ArrangeOverflow, arrangeBed, arrangeVolumeCaption, unplacedNames } from "./arrange-overflow";
import type { PlacementControls } from "./placement-controls";
import { plateLabel } from "./server-slice";
import "./arrange.css";

type Plate = { readonly id: EditorPlateId; readonly number: number; readonly items: number };
type Result = ArrangeProposal & { readonly locked: number };
type Moved = { readonly title: string; readonly detail: string };
type Bed = ReturnType<typeof arrangeBed>;
type Notice = {
  readonly plate: EditorPlateId;
  readonly revision: number;
  readonly bed: Bed;
  readonly message: Result | Moved | { readonly error: "missing-build-volume" } | string;
};
type PlacementTarget = NonNullable<ReturnType<PlacementControls["target"]>>;

function samePlacementTarget(current: PlacementTarget | undefined, expected: PlacementTarget) {
  if (current?.scene !== expected.scene) return false;
  const keys = current.keys;
  return keys.size === expected.keys.size && [...expected.keys].every((key) => keys.has(key));
}

const count = (n: number) => `${n} ${n === 1 ? "part" : "parts"}`;

function outcome(result: Result, plate: Plate) {
  const unplaced = result.unplaced.length;
  const title = `${count(unplaced || result.arranged)} ${unplaced ? "unplaced" : "arranged"} on ${plateLabel(plate.number)}`;
  return html`
    <h2 class="slicer-page-name">${title}</h2>
    ${
      unplaced
        ? html`<p class="slicer-page-arrange-line">${unplacedNames(result.unplaced)} stayed where ${unplaced === 1 ? "it was" : "they were"}.
      ${result.arranged ? `${count(result.arranged)} fit in the arrangement.` : "Nothing was moved."}</p>`
        : nothing
    }
    ${result.locked ? html`<p class="slicer-page-arrange-line">${count(result.locked)} left unchanged because of locks.</p>` : nothing}
    <p class="slicer-page-caption slicer-page-arrange-line">${result.edits.length ? "Use Undo to restore the previous arrangement." : "No placement changed."}
      No other plate has changed.</p>`;
}

function noticeBody(message: Notice["message"], plate: Plate) {
  if (typeof message === "string") return html`<p class="slicer-page-arrange-line">${message}</p>`;
  if ("error" in message)
    return html`<p class="slicer-page-arrange-line" data-arrange-error=${message.error}>
      The selected printer has no published build volume. Choose a printer with known geometry to arrange parts.</p>`;
  if ("title" in message)
    return html`
    <h2 class="slicer-page-name">${message.title}</h2>
    <p class="slicer-page-caption slicer-page-arrange-line">${message.detail}</p>`;
  return outcome(message, plate);
}

function overflowParts(message: Notice["message"], readOnly: boolean) {
  if (readOnly || typeof message === "string" || !("unplaced" in message)) return;
  return message.unplaced.length ? message.unplaced : undefined;
}

/** Arrange remains one document edit; reporting an unplaced part never moves it to another plate. */
export class ArrangeControls {
  readonly #placements: ModelPlacement;
  readonly #overflow: ArrangeOverflow;
  #busy: object | undefined;
  #notice: Notice | undefined;

  constructor(
    host: HTMLElement,
    private readonly model: OpenModel,
    private readonly placement: PlacementControls | undefined,
    private readonly update: () => void,
    private readonly select: (to: EditorPlateId) => void,
  ) {
    this.#placements = model.parts.placement;
    this.#overflow = new ArrangeOverflow(host, model);
  }

  clear() {
    this.#busy = this.#notice = undefined;
    this.#overflow.close();
  }

  button(plate: Plate, readOnly: boolean) {
    return html`<button type="button" class="chip slicer-page-placement-toggle" data-arrange
      ?disabled=${readOnly || !plate.items} aria-busy=${!!this.#busy}
      @click=${() => this.#start(plate.id)}>
      ${svg`<svg class="slicer-page-tool-icon" viewBox="0 0 24 24"
        aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round">
        <path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z"></path>
      </svg>`}<span>Arrange</span></button>`;
  }

  notice(plate: Plate | undefined, readOnly = false) {
    const notice = this.#notice;
    if (!plate || notice?.plate !== plate.id || !this.#current(notice)) return nothing;
    const { message, bed } = notice;
    const unplaced = overflowParts(message, readOnly);
    return html`<section class="slicer-page-arrange-notice" role="status" aria-live="polite">
      ${noticeBody(message, plate)}
      ${bed.volume ? arrangeVolumeCaption(bed.volume) : nothing}
      ${
        unplaced
          ? html`
        <div><button type="button" data-action="primary" @click=${(event: Event) =>
          void this.#choose(plate, notice, unplaced, event)}>Choose another plate…</button></div>`
          : nothing
      }
    </section>`;
  }

  #current({ plate, revision, bed }: Notice) {
    return this.model.physicalTarget === bed.setup && this.#placements.geometryRevision(plate) === revision;
  }

  #choose(plate: Plate, notice: Notice, parts: Result["unplaced"], event: Event) {
    const { bed } = notice;
    if (this.#notice !== notice || !this.#current(notice) || !bed.volume) return;
    return this.#overflow.open(plate, parts, bed.volume, event, (to, allocated) => {
      this.select(to.id);
      this.#show(to.id, bed, {
        title: `${count(parts.length)} moved to ${plateLabel(to.number)}`,
        detail: `One Undo returns ${parts.length === 1 ? "the part" : "the parts"} to ${plateLabel(plate.number)}${allocated ? " and removes the new plate" : ""}.`,
      });
    });
  }

  #start(plate: EditorPlateId) {
    if (this.#busy) return;
    const bed = arrangeBed(this.model.physicalTarget);
    if (!bed.volume) return this.#show(plate, bed, { error: "missing-build-volume" });
    const target = this.placement?.target(plate);
    if (!target) return this.#show(plate, bed, "This plate isn’t ready to arrange.");
    const session = this.#placements.arrange(plate, target.scene, target.keys, bed.volume.volume);
    if (!session) return this.#show(plate, bed, "This plate isn’t ready to arrange.");
    if (session.status !== "ready")
      return this.#show(
        plate,
        bed,
        session.status === "plate-locked"
          ? "This plate is locked for automatic changes."
          : "No unlocked parts to arrange.",
      );
    const expected = { ...target, keys: new Set(target.keys) };
    const token = {};
    // A target edit followed by Undo can restore the exact same setup, but not the edit stamp.
    const stamp = this.model.editStamp;
    this.#busy = token;
    this.#show(plate, bed, "Arranging parts…");
    const active = () => this.#isRunCurrent(plate, token, stamp, expected);
    void session.run(active).then(
      (result) => this.#finish(plate, token, bed, result && { ...result, locked: session.locked }),
      () => this.#finish(plate, token, bed, undefined),
    );
  }

  #isRunCurrent(plate: EditorPlateId, token: object, stamp: object, expected: PlacementTarget) {
    return (
      this.#busy === token &&
      this.model.editStamp === stamp &&
      samePlacementTarget(this.placement?.target(plate), expected)
    );
  }

  #finish(plate: EditorPlateId, token: object, bed: Bed, result: Result | undefined) {
    if (this.#busy !== token) return;
    this.#busy = undefined;
    if (this.model.physicalTarget !== bed.setup) {
      this.#notice = undefined;
      this.update();
      return;
    }
    const message = result?.arranged || result?.unplaced.length ? result : undefined;
    this.#show(
      plate,
      bed,
      message ?? "No parts were moved. The document or selection changed, or geometry couldn’t be checked.",
    );
  }

  #show(plate: EditorPlateId, bed: Bed, message: Notice["message"]) {
    this.#notice = { plate, bed, message, revision: this.#placements.geometryRevision(plate) };
    this.update();
  }
}
