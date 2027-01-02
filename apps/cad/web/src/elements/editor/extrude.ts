import type { ViewBody, ViewportClick } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing } from "lit";
import type { Step } from "../../design/design";
import type { CadEditor } from "./editor";
import { commitExtrusion } from "./extrude-commit";
import * as controls from "./extrude-controls";
import { DepthHandles } from "./extrude-depth-handles";
import { depthPreview } from "./extrude-depth-view";
import {
  available,
  type CutTarget,
  chooseEnd,
  chooseSides,
  type Depth,
  type Editing,
  existing,
  type Mode,
  startProfile,
  statusOf,
  targetAt,
  targetChoice,
} from "./extrude-draft";
import { depthIssue, extentFocus, hasExtent, type Side, usesBothDistances } from "./extrude-extent";
import { ExtrudeFaces } from "./extrude-faces";
import { ExtrudePreview } from "./extrude-preview";

/** The active tool owns a temporary drawing. Only commit sends a command to the design. */
export class CadExtrude {
  #mode: Mode | undefined;
  #returnToSizes: (() => void) | undefined;
  readonly #preview = new ExtrudePreview(
    () => this.#depth,
    (draft) => this.#valid(draft),
    () => this.host.requestUpdate(),
  );
  readonly faces: ExtrudeFaces;
  readonly #handles = new DepthHandles(
    () => this.#depth,
    (text, side) => this.#change(text, side),
    () => void this.#commit(),
  );

  constructor(
    private readonly host: CadEditor,
    private readonly canStart: () => boolean,
    private readonly editSketch: (step: Step) => void,
  ) {
    this.faces = new ExtrudeFaces(
      (draft) => this.#valid(draft),
      (draft, focus) => this.#begin(draft, focus),
      host,
    );
    host.addEventListener("viewport-camera", () => {
      if (this.#depth) host.requestUpdate();
    });
    host.addEventListener("viewport-click", this.#pickOnModel);
  }

  get active() {
    return this.#mode !== undefined;
  }
  get #depth() {
    return this.#mode?.phase === "depth" ? this.#mode : undefined;
  }
  reset() {
    this.#mode = undefined;
    this.#returnToSizes = undefined;
    this.#preview.clear();
    this.faces.reset();
    this.#handles.reset();
  }
  #show(mode: Mode, focus?: string) {
    this.#mode = mode;
    this.host.requestUpdate();
    if (focus)
      void this.host.updateComplete.then(() => {
        if (this.#mode === mode) this.host.querySelector<HTMLElement>(focus)?.focus();
      });
  }
  #valid({ open, base }: Editing) {
    return open === this.host.design && available(open) && open.shown.state.number === base.number;
  }
  #start = () => {
    const open = this.host.design;
    if (!available(open) || !this.canStart()) return;
    this.#show(startProfile(open), ".cad-editor-extrude-profile");
  };

  #choose = ({ step: source, shape }: controls.Choice) => {
    const draft = this.#mode;
    if (draft?.phase !== "pick" || !shape || !this.#valid(draft)) return;
    this.#begin({ phase: "depth", open: draft.open, base: draft.base, source, shape, text: "10 mm" });
  };
  #begin(draft: Depth, focus: string | false = extentFocus(draft)) {
    this.#handles.reset();
    this.#preview.clear();
    this.#show(draft, focus || undefined);
    this.#preview.refresh();
  }

  #end = (end: Depth["end"]) => {
    const draft = this.#depth;
    if (!draft || draft.committing) return;
    const next = chooseEnd(draft, end);
    if (end === "face") this.faces.open(next, draft);
    else if (next !== draft) this.#begin(next, false);
  };

  #sides = (two: boolean) => {
    const draft = this.#depth;
    if (!draft || draft.committing) return;
    const next = chooseSides(draft, two);
    if (next !== draft) this.#begin(next, false);
  };

  #result = (cut: boolean) => {
    const draft = this.#depth;
    if (!draft || draft.step || draft.committing) return;
    if (!cut) return draft.target && this.#begin({ ...draft, target: undefined, end: undefined, issue: undefined });
    const target = targetChoice(draft);
    this.#show(target, target.targets.length ? ".cad-editor-cut-target" : ".cad-editor-cut-back");
  };

  #pickOnModel = ({ detail }: CustomEvent<ViewportClick>) => {
    const view = this.host.querySelector<ViewportView>("viewport-view");
    if (this.faces.pickOnModel(view, detail)) return;
    const mode = this.#mode;
    if (mode?.phase !== "target") return;
    const target = targetAt(mode, view, detail);
    if (target) this.#target(target);
  };
  #target = (target: CutTarget) => {
    const mode = this.#mode;
    if (mode?.phase === "target" && this.#valid(mode.draft)) this.#begin({ ...mode.draft, target, issue: undefined });
  };
  canEdit = (step: Step) => available(this.host.design) && this.canStart() && !!existing(this.host.design, step);
  edit = (step: Step, back?: () => void, focus?: string) => {
    const open = this.host.design;
    if (!available(open) || !this.canStart()) return;
    const draft = existing(open, step);
    if (!draft) return;
    this.#returnToSizes = back;
    this.#begin(draft, focus);
  };

  #close = () => {
    const back = this.#returnToSizes;
    this.reset();
    if (back) return back();
    this.host.requestUpdate();
    void this.host.updateComplete.then(() => {
      if (!this.active) this.host.querySelector<HTMLElement>(".cad-editor-extrude-start")?.focus();
    });
  };

  cancel = () => {
    if (!this.#depth?.committing) this.#close();
  };
  escape(event: KeyboardEvent) {
    if (event.key !== "Escape" || !this.active) return false;
    this.cancel();
    return true;
  }

  #change = (text: string, side: Side) => {
    const draft = this.#depth;
    if (!draft || draft.committing || draft[side] === text) return;
    this.#show({ ...draft, [side]: text, issue: undefined });
    this.#preview.refresh();
  };

  #leaveDepth = (event: FocusEvent) => {
    const draft = this.#depth;
    if (!draft?.step || draft.end || draft.committing || draft.text === draft.step.input["distance"]) return;
    if (usesBothDistances(draft)) return;
    if (this.#workingWithDepthControl(event.relatedTarget)) return;
    if (!hasExtent(draft)) this.#show({ ...draft, issue: depthIssue(draft) });
    else void this.#commit();
  };

  #workingWithDepthControl = (target: EventTarget | null) =>
    this.#handles.active ||
    (target instanceof Element && target.closest(".cad-editor-extrude-arrow, .cad-editor-extrude-result"));

  #commit = () =>
    commitExtrusion({
      preview: this.#preview,
      current: () => this.#depth,
      valid: (draft) => this.#valid(draft),
      show: (draft, focus) => this.#show(draft, focus),
      close: this.#close,
    });

  viewBodies(bodies: readonly ViewBody[]) {
    if (this.faces.active) return bodies;
    const pointed = this.#mode?.phase === "target" && this.#mode.pointed;
    return pointed
      ? bodies.map((body) => (body.id === pointed.id ? { ...body, highlighted: true } : body))
      : this.#preview.view(bodies);
  }

  tool() {
    if (this.active) return controls.extrudeTool(this.#start, this.cancel, !!this.#depth?.committing);
    return available(this.host.design) ? controls.extrudeTool(this.#start, undefined, !this.canStart()) : nothing;
  }

  status = () => controls.extrudeStatus(statusOf(this.#mode));
  render(view: ViewportView | undefined) {
    if (this.faces.active) return this.faces.render();
    const mode = this.#mode;
    if (!mode) return nothing;
    if (mode.phase !== "depth")
      return controls.pickCard(mode, {
        show: (next) => this.#show(next),
        pick: this.#choose,
        target: this.#target,
        back: (draft) => this.#begin(draft),
        edit: (step) => {
          this.#close();
          this.editSketch(step);
        },
      });
    return html`
      ${depthPreview(view, mode, this.#handles, this.#commit)}
      ${controls.depthControls(mode, {
        issue: this.#preview.issue(mode),
        move: this.#change,
        submit: this.#commit,
        leave: this.#leaveDepth,
        cancel: this.cancel,
        fromSizes: !!this.#returnToSizes,
        result: this.#result,
        chooseEnd: this.#end,
        chooseSides: this.#sides,
        replaceFace: () => this.#end("face"),
        calculated: this.#preview.calculated(mode),
        ready: this.#preview.ready(mode),
      })}
    `;
  }
}
