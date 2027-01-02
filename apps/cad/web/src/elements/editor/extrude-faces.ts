import type { ViewportClick } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing, type ReactiveControllerHost } from "lit";
import { find, referenceTo } from "../../engine/find";
import { DrawStore } from "../../open/drawing";
import type { Model, Picked } from "../../select/parts";
import { pickAt } from "../../select/pick";
import type { Depth } from "./extrude-draft";
import { extentFocus } from "./extrude-extent";
import { selectionNames } from "./selected";
import { sizeIn } from "./sketch-input";

type Draft = { readonly input: Depth; readonly previous: Depth; readonly drawing?: DrawStore; readonly unnamed?: true };

function exactFace(models: readonly Model[], part: Picked) {
  const at = models.findIndex(({ id }) => id === part.body);
  if (at < 0) return undefined;
  const topologies = models.map(({ parts }) => parts?.topology ?? { faces: [], edges: [], corners: [] });
  const reference = referenceTo(topologies, "face", { body: at, index: part.index });
  if (reference?.kind !== "face") return undefined;
  const named = find(topologies, reference);
  return named.ok && named.part.body === at && named.part.index === part.index ? reference : undefined;
}

export function faceControls(
  draft: Depth,
  {
    calculated,
    replaceFace,
    cancel,
    ready,
  }: {
    readonly calculated: number | undefined;
    readonly replaceFace: () => void;
    readonly cancel: () => void;
    readonly ready: boolean;
  },
) {
  return html`
    <p class="cad-editor-inspection-note">${draft.faceName ?? (draft.endFace ? "Saved end face" : "Choose an end face.")}</p>
    ${
      calculated === undefined
        ? nothing
        : html`<p class="cad-editor-inspection-note">Calculated depth · ${sizeIn(calculated, draft.base.design.units)}</p>`
    }
    <button type="button" class="chip" @click=${replaceFace} ?disabled=${draft.committing}>Pick a different face</button>
    <button id="cad-extrude-face-save" type="submit" data-action="primary" ?disabled=${!ready || !!draft.committing}>
      ${draft.step ? "Update step" : draft.target ? "Cut to face" : "Extrude to face"}
    </button>
    <button type="button" data-action="secondary" @click=${cancel} ?disabled=${draft.committing}>Cancel</button>`;
}

/** The prefix exists only during face picking; preview never replaces the published drawing. */
export class ExtrudeFaces {
  #draft: Draft | undefined;

  constructor(
    private readonly current: (draft: Depth) => boolean,
    private readonly begin: (draft: Depth, focus: string | false) => void,
    private readonly host: HTMLElement & ReactiveControllerHost,
  ) {}

  get drawing() {
    return this.#draft?.drawing;
  }

  get active() {
    return this.#draft !== undefined;
  }

  reset() {
    this.#draft = undefined;
  }

  open(input: Depth, previous: Depth) {
    const draft: Draft = { input, previous };
    this.#draft = draft;
    this.host.requestUpdate();
    void this.host.updateComplete.then(() => {
      if (this.#draft?.input === input) this.host.querySelector<HTMLElement>(".cad-editor-face-back")?.focus();
    });
    void input.open.prepareExtrudeFace(input.base.number, input.step?.id).then(
      (packet) => this.#prepared(draft, packet),
      () => this.#prepared(draft, undefined),
    );
  }

  #prepared(draft: Draft, packet: Awaited<ReturnType<Depth["open"]["prepareExtrudeFace"]>>) {
    if (draft !== this.#draft) return;
    if (!this.current(draft.input)) {
      this.reset();
      this.host.requestUpdate();
      return;
    }
    const drawing = new DrawStore();
    drawing.receive(packet);
    if (drawing.status !== "ready") {
      this.reset();
      this.begin({ ...draft.previous, issue: "CAD couldn’t show the end faces for this step." }, false);
      return;
    }
    drawing.selection.request("face");
    this.#draft = { ...draft, drawing };
    this.host.requestUpdate();
  }

  pick(part: Picked | undefined) {
    const draft = this.#draft;
    if (!draft?.drawing || part?.kind !== "face" || !this.current(draft.input)) return false;
    const endFace = exactFace(draft.drawing.selection.models, part);
    if (!endFace) {
      this.#draft = { ...draft, unnamed: true };
      this.host.requestUpdate();
      return true;
    }
    const faceName = selectionNames(draft.input.open.shown, draft.drawing).fullName(part);
    this.reset();
    this.begin({ ...draft.input, endFace, faceName, issue: undefined }, "#cad-extrude-face");
    return true;
  }

  pickOnModel(view: Pick<ViewportView, "sight"> | null, at: ViewportClick) {
    if (!this.drawing || !view?.sight) return false;
    this.pick(pickAt(this.drawing.selection.models, view.sight, at, "face"));
    return true;
  }

  render() {
    if (!this.#draft) return nothing;
    return html`<section class="cad-editor-extrude-card" aria-label="Choose the end face">
      <h2 class="cad-editor-inspection-title">Choose the end face</h2>
      <p>${this.drawing ? "Pick a flat face on the model or under Bodies." : "Loading faces…"}</p>
      ${this.#draft.unnamed ? html`<p role="alert">CAD can’t identify that face. Pick another face.</p>` : nothing}
      <button type="button" class="cad-editor-face-back" data-action="secondary" @click=${this.#back}>Cancel face pick</button>
    </section>`;
  }

  #back = () => {
    const previous = this.#draft?.previous;
    if (!previous) return;
    this.reset();
    this.begin(previous, extentFocus(previous));
  };
}
