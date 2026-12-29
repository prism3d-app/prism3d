import { html, nothing } from "lit";
import type { Step, Units } from "../../design/design";
import type { DesignState } from "../../design/history";
import type { Plane } from "../../engine/engine";
import type { OpenDesign } from "../../open/open-design";
import { type RectangleInput, readRectangle, rectangleInputOf } from "../../sketch/rectangle";
import type { CadEditor } from "./editor";
import { choosePlane, type Field, rectangleForm } from "./sketch-controls";
import { atCorner, byCorners, type Corner, sheetArea, sketchSheet } from "./sketch-sheet";
import "./sketch.css";

const bareNumber = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const withUnit = (text: string, units: Units) => (bareNumber.test(text.trim()) ? `${text.trim()} ${units}` : text);

function inputForBuild(input: RectangleInput, units: Units): RectangleInput {
  return {
    plane: input.plane,
    x: withUnit(input.x, units),
    y: withUnit(input.y, units),
    width: withUnit(input.width, units),
    height: withUnit(input.height, units),
  };
}

interface Draft {
  readonly phase: "draw";
  readonly base: DesignState;
  readonly open: OpenDesign;
  readonly input: RectangleInput;
  readonly step?: Step;
  readonly area: ReturnType<typeof sheetArea>;
  readonly first?: Corner | undefined;
  readonly hover?: Corner | undefined;
  readonly issue?: string | undefined;
  readonly pending?: boolean;
}

type Mode = { readonly phase: "plane"; readonly plane: Plane } | Draft;

function available(design: OpenDesign | undefined): design is OpenDesign {
  return !!design && !design.editing?.readOnly && !design.shown.unavailable && !design.shown.stopped;
}

function nameOf(design: DesignState["design"]) {
  const names = new Set(design.steps.map(({ name }) => name));
  let number = 1;
  while (names.has(`Sketch ${number}`)) number++;
  return `Sketch ${number}`;
}

function validDraft({ open, base }: Draft, current: OpenDesign | undefined) {
  return open === current && available(open) && open.shown.state.number === base.number;
}

/** Holds only the unfinished sketch. Finish issues the same command used by other design clients. */
export class CadSketch {
  #mode: Mode | undefined;

  constructor(
    private readonly host: CadEditor,
    private readonly canStart: () => boolean,
  ) {}

  get active() {
    return this.#mode !== undefined;
  }

  reset() {
    this.#mode = undefined;
  }

  #show(mode: Mode | undefined, focus?: string) {
    this.#mode = mode;
    this.host.requestUpdate();
    if (focus)
      void this.host.updateComplete.then(() => {
        if (this.#mode === mode) this.host.querySelector<HTMLElement>(focus)?.focus();
      });
  }

  #start = () => {
    if (!available(this.host.design) || !this.canStart()) return;
    this.#show({ phase: "plane", plane: "xy" }, ".cad-editor-sketch-plane-choice");
  };

  edit = (step: Step) => {
    const input = rectangleInputOf(step);
    const open = this.host.design;
    if (!input || !available(open) || !this.canStart()) return;
    const base = open.shown.state;
    this.#show(
      { phase: "draw", base, open, step, input, area: sheetArea(readRectangle(input, base.design)) },
      "#cad-sketch-width",
    );
  };

  canEdit = (step: Step) => !!rectangleInputOf(step) && available(this.host.design) && this.canStart();

  #choose = (event: SubmitEvent) => {
    event.preventDefault();
    const open = this.host.design;
    const mode = this.#mode;
    if (mode?.phase !== "plane" || !available(open)) return;
    const input = { plane: mode.plane, x: "0", y: "0", width: "", height: "" };
    this.#show({ phase: "draw", base: open.shown.state, open, input, area: sheetArea() }, "#cad-sketch-width");
  };

  cancel = () => {
    if (this.#mode?.phase === "draw" && this.#mode.pending) return;
    this.#show(undefined, ".cad-sketch-start");
  };

  escape(event: KeyboardEvent) {
    if (!this.#mode || event.key !== "Escape") return false;
    if (this.#mode.phase === "draw" && this.#mode.first) {
      this.#show({ ...this.#mode, first: undefined, hover: undefined });
    } else this.cancel();
    return true;
  }

  #corner = (point: Corner) => {
    const draft = this.#mode;
    if (draft?.phase !== "draw" || draft.pending) return;
    const { first, input } = draft;
    const { units } = draft.base.design;
    if (!first) {
      this.#show({ ...draft, input: atCorner(input, point, units), first: point });
      return;
    }
    const rectangle = byCorners(input.plane, first, point, units);
    if (!readRectangle(rectangle, draft.base.design)) return;
    this.#show({ ...draft, input: rectangle, first: undefined, hover: undefined, issue: undefined });
  };

  #float = (point: Corner | undefined) => {
    const draft = this.#mode;
    if (draft?.phase === "draw" && draft.first) this.#show({ ...draft, hover: point });
  };

  #input = (field: Field, value: string) => {
    const draft = this.#mode;
    if (draft?.phase !== "draw") return;
    this.#show({
      ...draft,
      input: { ...draft.input, [field]: value },
      first: undefined,
      hover: undefined,
      issue: undefined,
    });
  };

  #finish = async (event: SubmitEvent) => {
    event.preventDefault();
    const draft = this.#mode;
    if (draft?.phase !== "draw" || draft.pending) return;
    const { open, base, step } = draft;
    if (!validDraft(draft, this.host.design)) {
      this.#show({ ...draft, issue: "The design changed or became read only. Cancel and reopen the sketch." });
      return;
    }
    const input = inputForBuild(draft.input, base.design.units);
    if (!readRectangle(input, base.design)) {
      this.#show({ ...draft, issue: "Enter valid coordinates and a width and height greater than zero." });
      return;
    }
    const pending = { ...draft, pending: true };
    this.#show(pending);
    const answer = await open.run(
      step
        ? { type: "step.change", step: step.id, input }
        : { type: "step.add", step: "sketch", name: nameOf(base.design), input },
    );
    if (this.#mode !== pending) return;
    if (answer?.ok) this.#show(undefined, ".cad-sketch-start");
    else this.#show({ ...draft, issue: "CAD couldn’t finish this sketch. Your changes are still here." });
  };

  tool() {
    if (this.#mode) {
      const { phase } = this.#mode;
      return html`
        <span class="cad-editor-sketch-mode">${phase === "plane" ? "Sketch plane" : "Rectangle"}</span>
        <button type="button" class="chip" @click=${this.cancel}
          ?disabled=${phase === "draw" && this.#mode.pending}>Cancel sketch</button>`;
    }
    if (!available(this.host.design)) return nothing;
    return html`<button type="button" class="chip cad-sketch-start"
      ?disabled=${!this.canStart()} @click=${this.#start}>Sketch</button>`;
  }

  status() {
    if (!this.#mode) return nothing;
    const { phase } = this.#mode;
    return html`<p class="cad-editor-selection">${phase === "plane" ? "Choose a sketch plane" : `${this.#mode.input.plane.toUpperCase()} plane · Rectangle`}</p>`;
  }

  #plane = (plane: Plane) => this.#show({ phase: "plane", plane });

  #fit = () => {
    const draft = this.#mode;
    if (draft?.phase !== "draw") return;
    const { design } = draft.base;
    const rectangle = readRectangle(inputForBuild(draft.input, design.units), design);
    this.#show({ ...draft, area: sheetArea(rectangle) });
  };

  render() {
    const mode = this.#mode;
    if (!mode) return nothing;
    if (mode.phase === "plane")
      return html`<div class="cad-editor-sketch-workspace">${choosePlane(mode.plane, this.#plane, {
        submit: this.#choose,
        cancel: this.cancel,
      })}</div>`;
    const { input, first, hover, area } = mode;
    const { design } = mode.base;
    const units = design.units;
    const current = readRectangle(inputForBuild(input, units), design);
    const drawn = first && hover ? readRectangle(byCorners(input.plane, first, hover, units), design) : current;
    return html`<div class="cad-editor-sketch-workspace">
      ${rectangleForm({
        rectangle: input,
        units,
        pickedCorner: !!first,
        pending: !!mode.pending,
        issue: mode.issue,
        input: this.#input,
        fit: this.#fit,
        canFit: !!current,
        submit: this.#finish,
        cancel: this.cancel,
      })}
      <div class="cad-editor-sketch-drawing">
        ${sketchSheet({
          area,
          plane: input.plane,
          rectangle: drawn,
          corner: first,
          pending: !!first,
          click: this.#corner,
          move: this.#float,
        })}
      </div>
    </div>`;
  }
}
