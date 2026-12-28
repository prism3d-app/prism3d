import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing, type ReactiveController, render } from "lit";
import type { Units } from "../../design/design";
import { InspectionDrawing } from "../../section/appearance";
import { readDistance, type Section, standardSection, unitInMillimetres, visibleCenter } from "../../section/plane";
import { flatFace } from "../../select/face";
import type { Picked } from "../../select/parts";
import type { CadEditor } from "./editor";
import { handleAt, SectionHandle } from "./section-handle";
import { sectionPanel } from "./section-panel";
import { selectionNames } from "./selected";
import "./inspection.css";

/** These are temporary view settings, independent of the open design and its commands. */
export class CadInspection implements ReactiveController {
  #tools: HTMLElement | undefined;
  #section: Section | undefined;
  #seeThrough = false;
  #draft: string | undefined;
  #invalid = false;
  readonly #drawing = new InspectionDrawing();
  readonly #handle = new SectionHandle({
    move: (distance) => this.#move(distance),
    unit: () => unitInMillimetres(this.units),
  });

  constructor(private readonly host: CadEditor) {
    host.addController(this);
    host.addEventListener("viewport-camera", this.reframe);
  }

  get tools() {
    if (!this.#tools) {
      this.#tools = this.host.ownerDocument.createElement("div");
      this.#tools.className = "cad-editor-inspection-tools";
    }
    return this.#tools;
  }

  get section() {
    return this.#section;
  }

  get seeThrough() {
    return this.#seeThrough;
  }

  get units(): Units {
    return this.host.design?.shown.state.design.units ?? "mm";
  }

  get #models() {
    return this.host.drawing?.selection.models ?? [];
  }

  get appearance() {
    return this.#drawing.show(this.#models, this.#section, this.#seeThrough);
  }

  reframe = () => {
    if (this.#section) this.host.requestUpdate();
  };

  hostDisconnected() {
    this.#handle.reset();
  }

  hostUpdated() {
    render(this.#controls(), this.tools);
  }

  reset() {
    this.#section = undefined;
    this.#seeThrough = false;
    this.#draft = undefined;
    this.#invalid = false;
    this.#handle.reset();
  }

  canStartAt(part: Picked | undefined) {
    return flatFace(this.#models, part) !== undefined;
  }

  startAt(part: Picked | undefined) {
    const design = this.host.design;
    const face = flatFace(this.#models, part);
    if (!part || !face || !design) return false;
    const label = selectionNames(design.shown, design.drawing).fullName(part);
    this.#set({ anchor: { ...face, source: "face", label }, flipped: false, distance: 0 });
    return true;
  }

  close = () => {
    if (!this.#section) return false;
    this.#set(undefined);
    this.tools.querySelector<HTMLElement>(".cad-editor-section-toggle")?.focus();
    return true;
  };

  escape() {
    return this.#handle.cancel() || this.close();
  }

  #set(section: Section | undefined) {
    this.#handle.reset();
    this.#section = section;
    this.#draft = undefined;
    this.#invalid = false;
    this.host.requestUpdate();
  }

  #selectStandard(name: string) {
    const section = standardSection(name, visibleCenter(this.#models));
    if (section) this.#set(section);
  }

  #toggleSection = () => {
    if (!this.close()) this.#selectStandard("front");
  };

  #toggleSee = () => {
    this.#seeThrough = !this.#seeThrough;
    this.host.requestUpdate();
  };

  #flip = () => {
    const section = this.#section;
    if (section) this.#set({ ...section, flipped: !section.flipped });
  };

  #standard = ({ target }: Event) => {
    if (target instanceof HTMLSelectElement) this.#selectStandard(target.value);
  };

  #input = ({ target }: Event) => {
    if (target instanceof HTMLInputElement) this.#draft = target.value;
  };

  #commit = (event: Event) => {
    event.preventDefault();
    const { target } = event;
    const field = target instanceof HTMLFormElement ? target.elements.namedItem("distance") : target;
    if (!(field instanceof HTMLInputElement)) return;
    const mm = readDistance(field.value, this.units);
    if (mm !== undefined) return this.#move(mm);
    this.#draft = field.value;
    this.#invalid = true;
    this.host.requestUpdate();
  };

  #move(distance: number) {
    if (!this.#section || !Number.isFinite(distance)) return;
    this.#section = { ...this.#section, distance };
    this.#draft = undefined;
    this.#invalid = false;
    this.host.requestUpdate();
  }

  #controls() {
    const { section, seeThrough, units } = this;
    const empty = !this.#models.length;
    return html`
      <button type="button" class="chip cad-editor-section-toggle" aria-pressed=${!!section}
        aria-expanded=${!!section} ?disabled=${empty} @click=${this.#toggleSection}>Section</button>
      <button type="button" class="chip cad-editor-see-toggle" aria-pressed=${seeThrough}
        ?disabled=${empty} @click=${this.#toggleSee}>See-through</button>
      ${
        section
          ? sectionPanel({
              section,
              units,
              invalid: this.#invalid,
              text: this.#draft,
              input: this.#input,
              commit: this.#commit,
              standard: this.#standard,
              flip: this.#flip,
              close: this.close,
            })
          : nothing
      }`;
  }

  renderHandle(view: ViewportView | undefined) {
    const { section } = this;
    const sight = view?.sight;
    const canvas = view?.querySelector("canvas");
    if (!section || !sight || !canvas) return nothing;
    const center = visibleCenter(this.#models);
    if (!center) return nothing;
    return this.#handle.render(
      handleAt(section, center, sight),
      section.distance,
      canvas.clientWidth,
      canvas.clientHeight,
    );
  }
}
