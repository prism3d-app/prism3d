import { html, nothing, svg } from "lit";
import type { ArrangeProposal } from "../../open/arrange-projection";
import type { EditorPlateId } from "../../open/editor-document";
import type { ModelPlacement } from "../../open/model-placement";
import type { OpenModel } from "../../open/open-model";
import { referenceVolume } from "../../physical-target/reference-volume";
import { ArrangeOverflow, referenceLabel, unplacedNames } from "./arrange-overflow";
import type { PlacementControls } from "./placement-controls";
import { plateLabel } from "./server-slice";
import "./arrange.css";

type Plate = { readonly id: EditorPlateId; readonly number: number; readonly items: number };
type Result = ArrangeProposal & { readonly locked: number };
type Moved = { readonly title: string; readonly detail: string };
type Notice = { readonly plate: EditorPlateId; readonly revision: number; readonly message: Result | Moved | string };
type Target = NonNullable<ReturnType<PlacementControls["target"]>>;

function sameTarget(current: Target | undefined, expected: Target) {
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
  if ("title" in message)
    return html`
    <h2 class="slicer-page-name">${message.title}</h2>
    <p class="slicer-page-caption slicer-page-arrange-line">${message.detail}</p>`;
  return outcome(message, plate);
}

/** Arrange remains one document edit; reporting an unplaced part never moves it to another plate. */
export class ArrangeControls {
  readonly #model: ModelPlacement;
  readonly #overflow: ArrangeOverflow;
  #busy: object | undefined;
  #notice: Notice | undefined;

  constructor(
    host: HTMLElement,
    model: OpenModel,
    private readonly placement: PlacementControls | undefined,
    private readonly update: () => void,
    private readonly select: (to: EditorPlateId) => void,
  ) {
    this.#model = model.parts.placement;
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
      ${svg`<svg class="slicer-page-tool-icon slicer-page-arrange-icon" viewBox="0 0 24 24"
        aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round">
        <path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z"></path>
      </svg>`}<span>Arrange</span></button>`;
  }

  notice(plate: Plate | undefined, readOnly = false) {
    const notice = this.#notice;
    if (!plate || notice?.plate !== plate.id || notice.revision !== this.#model.geometryRevision(plate.id))
      return nothing;
    const { message } = notice;
    return html`<section class="slicer-page-arrange-notice" role="status" aria-live="polite">
      ${noticeBody(message, plate)}
      <p class="slicer-page-caption slicer-page-arrange-line">${referenceLabel()}</p>
      ${
        !readOnly && typeof message !== "string" && "unplaced" in message && message.unplaced.length
          ? html`
        <div><button type="button" data-action="primary" @click=${(event: Event) =>
          void this.#choose(plate, message.unplaced, event)}>Choose another plate…</button></div>`
          : nothing
      }
    </section>`;
  }

  #choose(plate: Plate, parts: Result["unplaced"], event: Event) {
    return this.#overflow.open(plate, parts, event, (to, allocated) => {
      this.select(to.id);
      this.#show(to.id, {
        title: `${count(parts.length)} moved to ${plateLabel(to.number)}`,
        detail: `One Undo returns ${parts.length === 1 ? "the part" : "the parts"} to ${plateLabel(plate.number)}${allocated ? " and removes the new plate" : ""}.`,
      });
    });
  }

  #start(plate: EditorPlateId) {
    if (this.#busy) return;
    const target = this.placement?.target(plate);
    const session = target && this.#model.arrange(plate, target.scene, target.keys, referenceVolume.volume);
    if (!target || !session) return this.#show(plate, "This plate isn’t ready to arrange.");
    if (session.status !== "ready")
      return this.#show(
        plate,
        session.status === "plate-locked"
          ? "This plate is locked for automatic changes."
          : "No unlocked parts to arrange.",
      );
    const expected = { ...target, keys: new Set(target.keys) };
    const token = {};
    this.#busy = token;
    this.#show(plate, "Arranging parts…");
    const active = () => this.#busy === token && sameTarget(this.placement?.target(plate), expected);
    void session.run(active).then(
      (result) => this.#finish(plate, token, result && { ...result, locked: session.locked }),
      () => this.#finish(plate, token, undefined),
    );
  }

  #finish(plate: EditorPlateId, token: object, result: Result | undefined) {
    if (this.#busy !== token) return;
    this.#busy = undefined;
    const message = result?.arranged || result?.unplaced.length ? result : undefined;
    this.#show(plate, message ?? "No parts were moved. The geometry or selection could not be arranged.");
  }

  #show(plate: EditorPlateId, message: Notice["message"]) {
    this.#notice = { plate, message, revision: this.#model.geometryRevision(plate) };
    this.update();
  }
}
