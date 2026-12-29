import { html, nothing } from "lit";
import type { Step } from "../../design/design";
import type { DesignState } from "../../design/history";
import type { Plane } from "../../engine/engine";
import type { OpenDesign } from "../../open/open-design";
import { readSketch, type SketchInput, sketchInputOf } from "../../sketch/sketch";
import type { CadEditor } from "./editor";
import { finishFocus, lineActions, lineSizeFocus, lineStartFocus } from "./line-actions";
import { blankLineFields, canExtend, emptyLine, type LineDraft, lineIn } from "./line-draft";
import { lineWorkspace } from "./line-workspace";
import { choosePlane, confirmFace, drawingMode, drawingStatus } from "./sketch-controls";
import { type FaceChoice, type FaceOutline, faceOutline, pickedFace, selectedFlatFace } from "./sketch-face";
import { emptySketch, type Shape, type SizedInput, sketchCommand, unitInput } from "./sketch-input";
import { sheetArea } from "./sketch-sheet";
import { type Draft, drawWorkspace, placing, type SketchDraft, sizedActions } from "./sketch-workspace";
import "./sketch.css";

type Mode =
  | { readonly phase: "plane"; readonly plane: Plane; readonly faceUnavailable?: boolean }
  | { readonly phase: "face"; readonly choice: FaceChoice; readonly open: OpenDesign; readonly base: DesignState }
  | Draft
  | LineDraft;

function available(design: OpenDesign | undefined): design is OpenDesign {
  return !!design && !design.editing?.readOnly && !design.shown.unavailable && !design.shown.stopped;
}

function validDraft({ open, base }: Pick<SketchDraft, "open" | "base">, current: OpenDesign | undefined) {
  return open === current && available(open) && open.shown.state.number === base.number;
}

const sizeFocus = (shape: SizedInput["shape"]) => (shape === "circle" ? "#cad-sketch-diameter" : "#cad-sketch-width");

/** Holds only the unfinished sketch. Finish issues the same command used by other design clients. */
export class CadSketch {
  #mode: Mode | undefined;
  readonly #line = lineActions(
    () => (this.#mode?.phase === "line" ? this.#mode : undefined),
    (draft, focus) => this.#show(draft, focus),
    () => this.#finish(),
    () => this.cancel(),
  );
  readonly #sizing = sizedActions(
    () => (this.#mode?.phase === "draw" ? this.#mode : undefined),
    (draft, focus) => this.#show(draft, focus),
  );

  constructor(
    private readonly host: CadEditor,
    private readonly canStart: () => boolean,
  ) {}

  get active() {
    return this.#mode !== undefined;
  }

  get coversModel() {
    return this.active && this.#mode?.phase !== "face";
  }

  reset() {
    this.#mode = undefined;
  }

  #show(mode: Mode | undefined, focus?: string) {
    this.#mode = mode;
    this.host.requestUpdate();
    if (focus)
      void this.host.updateComplete.then(() => {
        if (this.#mode === mode) this.host.querySelector<HTMLElement | SVGElement>(focus)?.focus();
      });
  }

  #start = () => {
    const open = this.host.design;
    if (!available(open) || !this.canStart()) return;
    const choice = pickedFace(open);
    if (choice) {
      this.#show({ phase: "face", choice, open, base: open.shown.state }, ".cad-editor-sketch-use-face");
      return;
    }
    this.#show(
      { phase: "plane", plane: "xy", faceUnavailable: !!selectedFlatFace(open) },
      ".cad-editor-sketch-plane-choice",
    );
  };

  #useFace = () => {
    const mode = this.#mode;
    if (mode?.phase !== "face") return;
    if (!validDraft(mode, this.host.design)) return this.cancel();
    const { plane, face } = mode.choice;
    this.#begin(mode.open, emptySketch("rectangle", plane, face), faceOutline(mode.choice));
  };

  edit = (step: Step) => {
    const input = sketchInputOf(step);
    const open = this.host.design;
    if (!input || !available(open) || !this.canStart()) return;
    this.#begin(open, input, undefined, step);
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
    if (
      !(draft?.phase === "draw" || draft?.phase === "line") ||
      draft.step ||
      draft.pending ||
      draft.input.shape === shape
    )
      return;
    if (draft.phase === "line" && draft.input.segments.length) return;
    const { plane, face } = draft.input;
    const input = shape === "line" ? emptyLine(plane, face) : emptySketch(shape, plane, face);
    this.#begin(draft.open, input, draft.outline);
  };

  #begin(open: OpenDesign, input: SketchInput, outline?: FaceOutline, step?: Step) {
    const base = open.shown.state;
    const shape = step ? readSketch(input, base.design) : undefined;
    const shared = { base, open, outline, ...(step && { step }), area: outline?.area ?? sheetArea(shape) };
    if (input.shape === "line") {
      const draft: LineDraft = { ...shared, phase: "line", input, fields: blankLineFields };
      this.#show(draft, !step ? lineStartFocus : canExtend(draft) && shape ? lineSizeFocus : finishFocus);
    } else this.#show({ ...shared, phase: "draw", input, placed: !!step }, sizeFocus(input.shape));
  }

  cancel = () => {
    if ((this.#mode?.phase === "draw" || this.#mode?.phase === "line") && this.#mode.pending) return;
    this.#show(undefined, ".cad-sketch-start");
  };

  escape(event: KeyboardEvent) {
    if (!this.#mode || event.key !== "Escape") return false;
    if (this.#mode.phase === "line") this.#line.cancel();
    else if (this.#mode.phase === "draw" && this.#mode.first) {
      this.#show({ ...this.#mode, first: undefined, hover: undefined });
    } else this.cancel();
    return true;
  }

  #finish = async (event?: SubmitEvent) => {
    event?.preventDefault();
    const draft = this.#mode;
    if (!draft || !("input" in draft) || draft.pending) return;
    if (!validDraft(draft, this.host.design)) {
      this.#show({ ...draft, issue: "The design changed or became read only. Cancel and reopen the sketch." });
      return;
    }
    if (draft.phase === "line") {
      if (!draft.input.segments.length) return;
      if (!lineIn(draft)) {
        this.#show({ ...draft, issue: "This chain no longer has usable segment lengths." });
        return;
      }
      await this.#commit(draft, draft.input);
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

  async #commit(draft: Draft | LineDraft, input: SketchInput) {
    const pending = { ...draft, pending: true };
    this.#show(pending);
    const answer = await draft.open.run(sketchCommand(input, draft.base.design, draft.step));
    if (this.#mode !== pending) return;
    if (answer?.ok) this.#show(undefined, ".cad-sketch-start");
    else this.#show({ ...draft, issue: "CAD couldn’t finish this sketch. Your changes are still here." });
  }

  tool() {
    if (this.#mode) {
      const mode = this.#mode;
      const draft = mode.phase === "draw" || mode.phase === "line" ? mode : undefined;
      const canSwitch = !draft?.step && !(draft?.phase === "line" && draft.input.segments.length);
      return drawingMode(draft?.input.shape, canSwitch ? this.#tool : undefined, !!draft?.pending, this.cancel);
    }
    if (!available(this.host.design)) return nothing;
    return html`<button type="button" class="chip cad-sketch-start"
      ?disabled=${!this.canStart()} @click=${this.#start}>Sketch</button>`;
  }

  status = () =>
    this.#mode?.phase === "face"
      ? html`<p class="cad-editor-selection">Selected flat face · ${this.#mode.choice.label}</p>`
      : drawingStatus(this.#mode?.phase === "draw" || this.#mode?.phase === "line" ? this.#mode.input : undefined);

  #plane = (plane: Plane) => {
    if (this.#mode?.phase === "plane") this.#show({ ...this.#mode, plane });
  };

  render() {
    const mode = this.#mode;
    if (!mode) return nothing;
    if (mode.phase === "face") return confirmFace(mode.choice.label, this.#useFace, this.cancel);
    if (mode.phase === "plane")
      return html`<div class="cad-editor-sketch-workspace">${choosePlane(
        mode.plane,
        this.#plane,
        {
          submit: this.#choose,
          cancel: this.cancel,
        },
        mode.faceUnavailable,
      )}</div>`;
    if (mode.phase === "line") return lineWorkspace(mode, this.#line);
    return drawWorkspace(mode, {
      ...this.#sizing,
      finish: this.#finish,
      cancel: this.cancel,
      fit: (area) => this.#show({ ...mode, area }),
    });
  }
}
