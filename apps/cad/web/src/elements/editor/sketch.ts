import { html, nothing } from "lit";
import type { Step } from "../../design/design";
import type { DesignState } from "../../design/history";
import type { OpenDesign } from "../../open/open-design";
import { readSketch, type SketchInput, sketchInputOf } from "../../sketch/sketch";
import type { CadEditor } from "./editor";
import { lineActions } from "./line-actions";
import { lineWorkspace } from "./line-workspace";
import { pathActions } from "./path-actions";
import { pathWorkspace } from "./path-workspace";
import { newPlane, type PlaneDraft, planeActions } from "./plane-draft";
import { planeWorkspace } from "./plane-workspace";
import { roundActions } from "./round-actions";
import type { RoundDraft } from "./round-draft";
import { roundWorkspace } from "./round-workspace";
import { confirmFace, drawingStatus } from "./sketch-controls";
import { type FaceChoice, type FaceOutline, faceOutline, pickedFace, selectedFlatFace } from "./sketch-face";
import { type GuideDraft, guideModes } from "./sketch-guide-modes";
import { emptySketch, sizingIssue, sketchCommand, type Tool } from "./sketch-input";
import { available, changeTool, type Drawing, drawing, sketchToolRow, subModes, validDraft } from "./sketch-mode";
import {
  cancelPick,
  type Draft,
  drawWorkspace,
  placedSize,
  placementInput,
  placing,
  rectangleStatus,
  sizedActions,
} from "./sketch-workspace";
import "./sketch.css";

type Mode =
  | PlaneDraft
  | { readonly phase: "face"; readonly choice: FaceChoice; readonly open: OpenDesign; readonly base: DesignState }
  | Drawing
  | RoundDraft
  | GuideDraft;

/** Holds only the unfinished sketch. Finish issues the same command used by other design clients. */
export class CadSketch {
  #mode: Mode | undefined;
  readonly #line = lineActions(
    () => (this.#mode?.phase === "line" ? this.#mode : undefined),
    (draft, focus) => this.#show(draft, focus),
    () => this.#finish(),
    () => this.cancel(),
  );
  readonly #path = pathActions(
    () => (this.#mode?.phase === "path" ? this.#mode : undefined),
    (draft, focus) => this.#show(draft, focus),
    () => this.#finish(),
    () => this.cancel(),
  );
  readonly #sizing = sizedActions(
    () => (this.#mode?.phase === "draw" ? this.#mode : undefined),
    (draft, focus) => this.#show(draft, focus),
  );
  readonly #round = roundActions(
    () => (this.#mode?.phase === "round" ? this.#mode : undefined),
    (draft, focus) => this.#show(draft, focus),
  );

  readonly #guides = guideModes(
    () => this.#mode,
    (mode, focus) => this.#show(mode, focus),
  );
  readonly #placing = planeActions(() => (this.#mode?.phase === "plane" ? this.#mode : undefined), {
    design: () => (available(this.host.design) ? this.host.design.shown.state.design : undefined),
    begin: (input) => available(this.host.design) && this.#begin(this.host.design, input),
    show: (mode, focus) => this.#show(mode, focus),
    cancel: () => this.cancel(),
  });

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

  get #drawing() {
    const mode = this.#mode;
    return mode?.phase === "round" ? mode.draft : mode && "input" in mode ? mode : undefined;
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
    this.#show(newPlane(!!selectedFlatFace(open)), ".cad-editor-sketch-plane-choice");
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

  #tool = (shape: Tool) => {
    const draft = this.#drawing;
    const next = draft && changeTool(draft, shape);
    if (next) this.#show(next.mode, next.focus);
  };

  #begin(open: OpenDesign, input: SketchInput, outline?: FaceOutline, step?: Step) {
    const { mode, focus } = drawing(open, input, outline, step);
    this.#show(mode, focus);
  }

  cancel = () => {
    if (this.#drawing?.pending) return;
    this.#show(undefined, ".cad-sketch-start");
  };

  escape(event: KeyboardEvent) {
    if (!this.#mode || event.key !== "Escape") return false;
    if (this.#guides.escape(this.#mode)) return true;
    if (this.#mode.phase === "line") this.#line.cancel();
    else if (this.#mode.phase === "path") this.#path.cancel();
    else if (this.#mode.phase === "round") this.#round.cancel();
    else if (this.#mode.phase === "plane") this.#placing.cancel();
    else if (this.#mode.phase === "draw" && this.#mode.first) {
      this.#show(cancelPick(this.#mode));
    } else this.cancel();
    return true;
  }

  #finish = async (event?: SubmitEvent) => {
    event?.preventDefault();
    const draft = this.#drawing;
    if (!draft || draft.pending) return;
    if (!validDraft(draft, this.host.design)) {
      this.#show({ ...draft, issue: "The design changed or became read only. Cancel and reopen the sketch." });
      return;
    }
    return draft.phase === "draw" ? this.#finishSize(draft) : this.#finishPath(draft);
  };

  async #finishPath(draft: Exclude<Drawing, Draft>) {
    if (!draft.input.segments.length) return;
    if (!readSketch(draft.input, draft.base.design)) {
      this.#show({ ...draft, issue: "This chain no longer has usable segments." });
      return;
    }
    await this.#commit(draft, draft.input);
  }

  async #finishSize(draft: Draft) {
    const input = placementInput(draft);
    if (!readSketch(input, draft.base.design)) {
      this.#show({ ...draft, issue: sizingIssue(input) });
      return;
    }
    if (placing(draft)) {
      this.#show(placedSize(draft, input), ".cad-editor-sketch-confirm");
      return;
    }
    await this.#commit(draft, input);
  }

  async #commit(draft: Drawing, input: SketchInput) {
    const pending = { ...draft, pending: true };
    this.#show(pending);
    const answer = await draft.open.run(sketchCommand(input, draft.base.design, draft.step));
    if (this.#mode !== pending) return;
    if (answer?.ok) this.#show(undefined, ".cad-sketch-start");
    else this.#show({ ...draft, issue: "CAD couldn’t finish this sketch. Your changes are still here." });
  }

  tool() {
    const within = this.#mode && subModes[this.#mode.phase];
    if (within)
      return html`<span class="cad-editor-sketch-mode">${within}</span>
        <button type="button" class="chip" @click=${this.cancel}>Cancel sketch</button>`;
    if (this.#mode)
      return sketchToolRow(this.#drawing, this.#tool, this.cancel, (mode, focus) => this.#show(mode, focus));
    if (!available(this.host.design)) return nothing;
    return html`<button type="button" class="chip cad-sketch-start"
      ?disabled=${!this.canStart()} @click=${this.#start}>Sketch</button>`;
  }

  status = () => {
    const mode = this.#mode;
    if (mode?.phase === "relations")
      return html`<p class="cad-editor-selection">Constraints · ${mode.first.label} and ${mode.second.label}</p>`;
    if (mode?.phase === "dimension")
      return html`<p class="cad-editor-selection">Dimension · ${mode.selected.label} · ${mode.selected.field}</p>`;
    if (mode?.phase === "face")
      return html`<p class="cad-editor-selection">Selected flat face · ${mode.choice.label}</p>`;
    return drawingStatus(this.#drawing?.input, mode?.phase === "draw" ? rectangleStatus(mode) : undefined);
  };

  render() {
    const mode = this.#mode;
    if (!mode) return nothing;
    if (mode.phase === "face") return confirmFace(mode.choice.label, this.#useFace, this.cancel);
    if (mode.phase === "plane")
      return planeWorkspace(
        mode,
        mode.drawing?.base.design.units ?? this.host.design?.shown.state.design.units ?? "mm",
        this.#placing,
      );
    if (mode.phase === "line") return lineWorkspace(mode, this.#line);
    if (mode.phase === "path") return pathWorkspace(mode, this.#path);
    if (mode.phase === "round") return roundWorkspace(mode, this.#round);
    const guide = this.#guides.render(mode);
    if (guide || mode.phase !== "draw") return guide ?? nothing;
    return drawWorkspace(mode, {
      ...this.#sizing,
      finish: this.#finish,
      cancel: this.cancel,
      fit: (area) => this.#show({ ...mode, area }),
    });
  }
}
