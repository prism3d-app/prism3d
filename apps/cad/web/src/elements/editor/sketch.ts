import { html, nothing } from "lit";
import type { Step } from "../../design/design";
import type { DesignState } from "../../design/history";
import type { Plane } from "../../engine/engine";
import type { OpenDesign } from "../../open/open-design";
import { readSketch, type SketchInput, sketchInputOf } from "../../sketch/sketch";
import type { CadEditor } from "./editor";
import { choosePlane, drawingMode, drawingStatus, sketchForm } from "./sketch-controls";
import {
  atPoint,
  byPoints,
  type Corner,
  emptySketch,
  type Field,
  type Shape,
  sketchCommand,
  unitInput,
} from "./sketch-input";
import { sheetArea, sketchSheet } from "./sketch-sheet";
import "./sketch.css";

interface Draft {
  readonly phase: "draw";
  readonly base: DesignState;
  readonly open: OpenDesign;
  readonly input: SketchInput;
  readonly step?: Step;
  readonly area: ReturnType<typeof sheetArea>;
  readonly first?: Corner | undefined;
  readonly hover?: Corner | undefined;
  readonly issue?: string | undefined;
  readonly pending?: boolean;
  readonly placed?: boolean;
}

type Mode = { readonly phase: "plane"; readonly plane: Plane } | Draft;

function available(design: OpenDesign | undefined): design is OpenDesign {
  return !!design && !design.editing?.readOnly && !design.shown.unavailable && !design.shown.stopped;
}

function validDraft({ open, base }: Draft, current: OpenDesign | undefined) {
  return open === current && available(open) && open.shown.state.number === base.number;
}

const sizeFocus = (shape: Shape) => (shape === "circle" ? "#cad-sketch-diameter" : "#cad-sketch-width");
const resolve = ({ input, base: { design } }: Draft) => readSketch(unitInput(input, design.units), design);
const placing = (draft: Draft) => draft.input.shape === "circle" && !draft.placed;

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
    const input = sketchInputOf(step);
    const open = this.host.design;
    if (!input || !available(open) || !this.canStart()) return;
    const base = open.shown.state;
    this.#show(
      { phase: "draw", base, open, step, input, placed: true, area: sheetArea(readSketch(input, base.design)) },
      sizeFocus(input.shape),
    );
  };

  canEdit = (step: Step) => !!sketchInputOf(step) && available(this.host.design) && this.canStart();

  #choose = (event: SubmitEvent) => {
    event.preventDefault();
    const open = this.host.design;
    const mode = this.#mode;
    if (mode?.phase !== "plane" || !available(open)) return;
    this.#begin(open, emptySketch("rectangle", mode.plane));
  };

  #tool = (shape: Shape) => {
    const draft = this.#mode;
    if (draft?.phase !== "draw" || draft.step || draft.pending || draft.input.shape === shape) return;
    const input = emptySketch(shape, draft.input.plane);
    this.#begin(draft.open, input);
  };

  #begin(open: OpenDesign, input: SketchInput) {
    this.#show({ phase: "draw", base: open.shown.state, open, input, area: sheetArea() }, sizeFocus(input.shape));
  }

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
      this.#show({ ...draft, input: atPoint(input, point, units), first: point, placed: false });
      return;
    }
    const sized = byPoints(input, first, point, units);
    if (!readSketch(sized, draft.base.design)) return;
    this.#show(
      { ...draft, input: sized, first: undefined, hover: undefined, issue: undefined, placed: true },
      sized.shape === "circle" ? ".cad-editor-sketch-confirm" : undefined,
    );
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
    if (!validDraft(draft, this.host.design)) {
      this.#show({ ...draft, issue: "The design changed or became read only. Cancel and reopen the sketch." });
      return;
    }
    const input = unitInput(draft.input, draft.base.design.units);
    if (!readSketch(input, draft.base.design)) {
      const size = input.shape === "circle" ? "a diameter" : "a width and height";
      this.#show({ ...draft, issue: `Enter valid coordinates and ${size} greater than zero.` });
      return;
    }
    if (placing(draft)) {
      this.#show(
        { ...draft, input, first: undefined, hover: undefined, placed: true, issue: undefined },
        ".cad-editor-sketch-confirm",
      );
      return;
    }
    await this.#commit(draft, input);
  };

  async #commit(draft: Draft, input: SketchInput) {
    const pending = { ...draft, pending: true };
    this.#show(pending);
    const answer = await draft.open.run(sketchCommand(input, draft.base.design, draft.step));
    if (this.#mode !== pending) return;
    if (answer?.ok) this.#show(undefined, ".cad-sketch-start");
    else this.#show({ ...draft, issue: "CAD couldn’t finish this sketch. Your changes are still here." });
  }

  tool() {
    if (this.#mode) {
      const draft = this.#mode.phase === "draw" ? this.#mode : undefined;
      return drawingMode(draft?.input.shape, draft?.step ? undefined : this.#tool, !!draft?.pending, this.cancel);
    }
    if (!available(this.host.design)) return nothing;
    return html`<button type="button" class="chip cad-sketch-start"
      ?disabled=${!this.canStart()} @click=${this.#start}>Sketch</button>`;
  }

  status = () => drawingStatus(this.#mode?.phase === "draw" ? this.#mode.input : undefined);

  #plane = (plane: Plane) => this.#show({ phase: "plane", plane });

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
    const current = resolve(mode);
    const drawn = first && hover ? readSketch(byPoints(input, first, hover, units), design) : current;
    const wantsPlacement = placing(mode);
    return html`<div class="cad-editor-sketch-workspace">
      ${sketchForm({
        sketch: input,
        units,
        pickedCorner: !!first,
        pending: !!mode.pending,
        issue: mode.issue,
        input: this.#input,
        fit: () => this.#show({ ...mode, area: sheetArea(current) }),
        canFit: !!current,
        placing: wantsPlacement,
        submit: this.#finish,
        cancel: this.cancel,
      })}
      <div class="cad-editor-sketch-drawing">
        ${sketchSheet({
          area,
          plane: input.plane,
          shape: drawn,
          corner: first,
          pending: !!first || wantsPlacement,
          sizeOnRelease: input.shape === "circle",
          click: this.#corner,
          move: this.#float,
        })}
      </div>
    </div>`;
  }
}
