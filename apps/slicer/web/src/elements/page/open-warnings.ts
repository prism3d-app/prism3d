import { html, nothing } from "lit";
import type { OpenModel } from "../../open/open-model";
import type { Notice, Ready } from "../../open/worker-side";
import { noticeRows } from "./notices";
import "./open-warnings.css";

// Approval and the paged list belong to this file session, not its name or the current route.
const reviews = new WeakMap<OpenModel, OpenWarnings>();

/** Gate the plate editor without starting its requests until the import is accepted. */
export class WarningGate {
  #review: OpenWarnings | undefined;
  #model: OpenModel | undefined;

  constructor(
    private readonly update: () => void,
    private readonly open: (model: OpenModel, ready: Ready, continued?: true) => void,
    private readonly cancel: () => void,
  ) {}

  sync(model: OpenModel | undefined) {
    this.clear();
    if (model?.shown.status !== "ready") return;
    this.#model = model;
    this.#review = warningsFor(model, model.shown);
    if (this.#review) this.#review.update = this.update;
    if (!this.pending) this.open(model, model.shown);
  }

  clear() {
    if (this.#review) this.#review.update = undefined;
    this.#model = undefined;
    this.#review = undefined;
  }

  get pending() {
    return this.#review !== undefined && !this.#review.accepted;
  }

  #continue = () => {
    const model = this.#model;
    if (model?.shown.status !== "ready" || !this.#review?.accept()) return;
    this.open(model, model.shown, true);
    this.update();
  };

  prompt() {
    return this.pending ? this.#review?.prompt(this.#continue, this.cancel) : undefined;
  }
}

export function warningsFor(model: OpenModel, ready: Ready) {
  if (!ready.warnings) return undefined;
  let review = reviews.get(model);
  if (!review) {
    review = new OpenWarnings(model, ready.warnings);
    reviews.set(model, review);
  }
  return review;
}

export class OpenWarnings {
  readonly #rows: Notice[] = [];
  #reading = false;
  #accepted = false;
  update: (() => void) | undefined;

  constructor(
    private readonly model: OpenModel,
    private readonly count: number,
  ) {
    void this.#more();
  }

  get accepted() {
    return this.#accepted;
  }

  accept() {
    if (!this.#rows.length) return false;
    this.#accepted = true;
    return true;
  }

  #more = async () => {
    if (this.#reading || this.#rows.length >= this.count) return;
    this.#reading = true;
    this.update?.();
    const offset = this.#rows.length;
    const rows = await this.model.warnings(offset);
    this.#reading = false;
    if (!rows) return; // The model worker closed or the session was replaced.
    this.#rows.push(...rows.slice(0, this.count - offset));
    this.update?.();
  };

  #list() {
    return html`<div class="slicer-page-warning-scroll" role="region" aria-label="Unreadable items" tabindex="0"
        aria-busy=${this.#reading}>
      <ul class="slicer-page-warning-list">${noticeRows(this.#rows)}</ul>
      ${
        this.#rows.length < this.count
          ? html`<button type="button" data-action="text" ?disabled=${this.#reading} @click=${this.#more}>
              Show more items
            </button>`
          : nothing
      }
    </div>`;
  }

  #heading() {
    return `${this.count} ${this.count === 1 ? "item" : "items"} could not be read`;
  }

  prompt(proceed: () => void, cancel: () => void) {
    const saved = this.model.library?.saved;
    return html`<section class="slicer-page-card slicer-page-warning-prompt"
      aria-label="Opening with warnings">
      <h2 class="slicer-page-heading">${this.#heading()}</h2>
      <p class="slicer-page-caption">
        <bdi>${this.model.name}</bdi> · ${saved ? `Revision ${saved.revision}` : "This device"}
      </p>
      <p class="slicer-page-note">You can continue editing without ${this.count === 1 ? "this item" : "these items"}. The original stays unchanged.</p>
      ${this.#list()}
      <button type="button" data-action="primary" aria-disabled=${!this.#rows.length} @click=${proceed}>Continue with warnings</button>
      <button type="button" data-action="secondary" @click=${cancel}>Cancel</button>
    </section>`;
  }

  banner() {
    return html`<section class="slicer-page-notice" role="status" data-group="warnings">
      <span>${this.#heading()}.</span>
      <button type="button" class="chip" data-slicer-focus="review" @click=${openReview}>Review items</button>
      <dialog class="slicer-page-warning-dialog" aria-label="Unreadable items">
        <h2 class="slicer-page-subtitle">${this.count} unreadable ${this.count === 1 ? "item" : "items"}</h2>
        ${this.#list()}
        <p class="slicer-page-note">The editor can’t use ${this.count === 1 ? "this item" : "these items"}. The original stays unchanged.</p>
        <form class="slicer-page-warning-actions" method="dialog">
          <button type="submit" data-action="primary" autofocus>Back to plate</button>
        </form>
      </dialog>
    </section>`;
  }
}

function openReview({ currentTarget }: Event) {
  if (!(currentTarget instanceof HTMLElement)) return;
  currentTarget.parentElement?.querySelector("dialog")?.showModal();
}
