import { html } from "lit";
import type { EditorPlateId } from "../../open/editor-document";
import type { ModelPlacement } from "../../open/model-placement";
import type { PartRef } from "../../open/part-membership";
import { partKey } from "../../open/part-placements";
import type { TurnProposal } from "../../open/turn-projection";
import { PartDialog } from "./part-dialog-host";
import { partRefusal } from "./part-dialogs";
import type { PlacementControls } from "./placement-controls";

const title = "Reduce supports";
const refusal = "Cannot turn automatically";

function description({ edits, unchanged, unverified }: TurnProposal, locked: number) {
  const messages = [`${edits.length} to turn`];
  if (unchanged) messages.push(`${unchanged} with no clear improvement`);
  if (locked) messages.push(`${locked} locked`);
  if (unverified) messages.push(`${unverified} could not be checked`);
  return messages.join(" · ");
}

function scoreOf(edits: TurnProposal["edits"], side: "before" | "after") {
  return edits.reduce((total, edit) => total + edit[side], 0);
}

/** Confirmation previews the estimate; the placed geometry only changes on Apply. */
export class TurnControls {
  readonly #dialog: PartDialog;
  #pending: object | undefined;

  constructor(
    private readonly host: HTMLElement,
    private readonly model: ModelPlacement,
    private readonly placement: PlacementControls | undefined,
  ) {
    this.#dialog = new PartDialog(host, this.close);
  }

  close = () => {
    this.#pending = undefined;
    if (this.#dialog.element.open) this.#dialog.close();
  };

  button = (plate: EditorPlateId) => html`
    <button type="button" class="chip slicer-page-placement-toggle" aria-keyshortcuts="Shift+R" data-reduce-supports
      @click=${(event: Event) => this.open(plate, event.currentTarget as HTMLElement)}>${title}</button>`;

  key(event: KeyboardEvent, plate: EditorPlateId) {
    if (
      event.defaultPrevented ||
      event.repeat ||
      !event.shiftKey ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.key.toLowerCase() !== "r" ||
      (event.target instanceof Element &&
        event.target.closest("input, textarea, select, dialog[open], [contenteditable]:not([contenteditable=false])"))
    )
      return false;
    const button = this.host.querySelector<HTMLElement>("[data-reduce-supports]");
    if (!button) return false;
    event.preventDefault();
    this.open(plate, button);
    return true;
  }

  #message(title: string, message: string) {
    this.#dialog.show(title, partRefusal(title, message, this.close));
  }

  #locked(plate: EditorPlateId, plateLocked: boolean, part?: PartRef) {
    const rotate = () => {
      this.close();
      const target = this.placement?.target(plate, part);
      const index = part && target?.scene.occurrences.find((row) => partKey(row.part) === partKey(part))?.start;
      if (index !== undefined) this.placement?.pick(target?.scene.bodies[index]?.id, false);
      const button = this.host.querySelector<HTMLButtonElement>('[data-placement-tool="rotate"]');
      button?.click();
      button?.focus();
    };
    this.#dialog.show(
      refusal,
      html`
      <h2 class="slicer-page-name">${refusal}</h2>
      <p class="slicer-page-caption" role="status">${plateLocked ? "This plate is locked" : "The selected parts are locked"} for automatic changes.
        Unlock ${plateLocked ? "it" : "them"} or rotate by hand.</p>
      <div class="slicer-page-plate-dialog-actions">
        <button type="button" data-action="primary" @click=${rotate}>Rotate by hand</button>
        <button type="button" data-action="secondary" @click=${this.close} autofocus>Back</button>
      </div>`,
    );
  }

  open(plate: EditorPlateId, opener: HTMLElement, part?: PartRef) {
    this.#dialog.opener = opener;
    const target = this.placement?.target(plate, part);
    const session = target && this.model.turn(plate, target.scene, target.keys);
    if (!session) return this.#message(title, "Select a part to turn.");
    if (session.status !== "ready") return this.#locked(plate, session.status === "plate-locked", part);

    const token = {};
    this.#pending = token;
    this.#dialog.show(
      title,
      html`
      <h2 class="slicer-page-name">${title}</h2>
      <progress aria-label="Estimating support exposure"></progress>
      <button type="button" data-action="secondary" @click=${this.close} autofocus>Cancel</button>`,
    );
    const current = () => this.placement?.target(plate, part)?.scene === target?.scene && session.current();
    void session.estimate().then((result) => {
      if (this.#pending !== token) return;
      if (!current()) return this.#stale();
      if (!result) return this.#message(refusal, "The estimate is unavailable. Nothing was changed.");
      if (!result.edits.length) {
        return this.#message(
          result.unchanged ? "No clear improvement" : refusal,
          `${description(result, session.locked)}. Nothing was changed.`,
        );
      }
      this.#review(result, session.locked, () => {
        if (this.#pending !== token) return;
        if (current() && result.apply()) this.close();
        else this.#stale();
      });
    });
  }

  #stale() {
    this.#message(refusal, "The plate changed. Try again with the current selection.");
  }

  #review(result: TurnProposal, locked: number, apply: () => void) {
    const reduction = Math.floor((1 - scoreOf(result.edits, "after") / scoreOf(result.edits, "before")) * 100);
    this.#dialog.show(
      title,
      html`
      <h2 class="slicer-page-name">${title}</h2>
      <p class="slicer-page-caption" role="status">${description(result, locked)}.</p>
      <p class="slicer-page-caption">Estimated ${reduction}% less support exposure for the parts to turn.
        This is not a slice result. Check fit and clearance after turning.</p>
      <div class="slicer-page-plate-dialog-actions">
        <button type="button" data-action="primary" @click=${apply}>Apply turn</button>
        <button type="button" data-action="secondary" @click=${this.close} autofocus>Cancel</button>
      </div>`,
    );
  }
}
