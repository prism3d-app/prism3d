import type { ViewBody, ViewportClick } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing } from "lit";
import type { Step } from "../../design/design";
import { pickAt } from "../../select/pick";
import { bodyChoice } from "./cut-controls";
import type { CadEditor } from "./editor";
import * as controls from "./extrude-controls";
import {
  available,
  type CutTarget,
  chooseEnd,
  type Depth,
  type Editing,
  existing,
  extentFocus,
  extrudeCommand,
  hasExtent,
  type Mode,
  profile,
  statusOf,
  targetsOf,
} from "./extrude-draft";
import { ExtrudeHandle } from "./extrude-handle";
import { ExtrudePreview } from "./extrude-preview";
import { sizeIn } from "./sketch-input";

/** The active tool owns a temporary drawing. Only commit sends a command to the design. */
export class CadExtrude {
  #mode: Mode | undefined;
  readonly #preview = new ExtrudePreview(
    () => this.#depth,
    (draft) => this.#valid(draft),
    () => this.host.requestUpdate(),
  );
  #dragText: string | undefined;
  readonly #handle = new ExtrudeHandle(
    () => {
      this.#dragText = this.#depth?.text;
    },
    (mm) => this.#moveTo(mm),
    (mm) => {
      this.#moveTo(mm);
      void this.#commit();
    },
    () => {
      if (this.#dragText !== undefined) this.#change(this.#dragText);
      this.#dragText = undefined;
    },
  );

  constructor(
    private readonly host: CadEditor,
    private readonly canStart: () => boolean,
    private readonly editSketch: (step: Step) => void,
  ) {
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
    this.#preview.clear();
    this.#dragText = undefined;
    this.#handle.reset();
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
    const base = open.shown.state;
    const choices = base.design.steps.flatMap((step) => profile(step, open) ?? []);
    this.#show({ phase: "pick", open, base, choices, shown: choices[0] }, ".cad-editor-extrude-profile");
  };

  #choose = ({ step: source, shape }: controls.Choice) => {
    const draft = this.#mode;
    if (draft?.phase !== "pick" || !shape || !this.#valid(draft)) return;
    this.#begin({ phase: "depth", open: draft.open, base: draft.base, source, shape, text: "10 mm" });
  };

  #begin(draft: Depth, focus: string | false = extentFocus(draft)) {
    this.#preview.clear();
    this.#show(draft, focus || undefined);
    this.#preview.refresh();
  }

  #end = (end: Depth["end"]) => {
    const draft = this.#depth;
    if (!draft || draft.committing) return;
    const next = chooseEnd(draft, end);
    if (next !== draft) this.#begin(next, false);
  };

  #result = (cut: boolean) => {
    const draft = this.#depth;
    if (!draft || draft.step || draft.committing) return;
    if (!cut) {
      if (draft.target) this.#begin({ ...draft, target: undefined, end: undefined, issue: undefined });
      return;
    }
    const targets = targetsOf(draft.open);
    this.#show(
      { phase: "target", draft, targets, pointed: targets[0] },
      targets.length ? ".cad-editor-cut-target" : ".cad-editor-cut-back",
    );
  };

  #pickOnModel = ({ detail }: CustomEvent<ViewportClick>) => {
    const mode = this.#mode;
    if (mode?.phase !== "target") return;
    const sight = this.host.querySelector<ViewportView>("viewport-view")?.sight;
    if (!sight) return;
    const pick = pickAt(mode.draft.open.drawing.selection.models, sight, detail, "body");
    const target = mode.targets.find(({ id }) => id === pick?.body);
    if (target) this.#target(target);
  };

  #target = (target: CutTarget) => {
    const mode = this.#mode;
    if (mode?.phase === "target" && this.#valid(mode.draft)) this.#begin({ ...mode.draft, target, issue: undefined });
  };

  canEdit = (step: Step) => available(this.host.design) && this.canStart() && !!existing(this.host.design, step);

  edit = (step: Step) => {
    const open = this.host.design;
    if (!available(open) || !this.canStart()) return;
    const draft = existing(open, step);
    if (draft) this.#begin(draft);
  };

  #close = () => {
    this.reset();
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

  #moveTo(mm: number) {
    const draft = this.#depth;
    if (draft) this.#change(sizeIn(mm, draft.base.design.units));
  }

  #change = (text: string) => {
    const draft = this.#depth;
    if (!draft || draft.committing || draft.text === text) return;
    this.#show({ ...draft, text, issue: undefined });
    this.#preview.refresh();
  };

  #commit = async () => {
    const draft = this.#depth;
    if (!draft || draft.committing || (draft.end && !this.#preview.ready(draft))) return;
    const refuse = (issue: string) => this.#show({ ...draft, issue }, extentFocus(draft));
    const changed = "The design changed. Cancel and reopen Extrude.";
    if (!this.#valid(draft)) return refuse(changed);
    if (!hasExtent(draft)) return refuse("Enter a depth greater than zero, for example 10 mm.");
    const pending = { ...draft, committing: true };
    this.#show(pending);
    const built = await this.#preview.check(draft);
    if (this.#depth !== pending) return;
    if (!this.#valid(draft)) return refuse(changed);
    if (built.issue) return refuse(built.issue);
    const answer = await draft.open.run(extrudeCommand(draft));
    if (this.#depth !== pending) return;
    if (answer?.ok) this.#close();
    else refuse("CAD couldn’t finish the extrusion. Your changes are still here.");
  };

  viewBodies(bodies: readonly ViewBody[]) {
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
    const mode = this.#mode;
    if (!mode) return nothing;
    if (mode.phase === "target")
      return bodyChoice(
        mode,
        (pointed) => this.#show({ ...mode, pointed }),
        this.#target,
        () => this.#begin(mode.draft),
      );
    if (mode.phase === "pick")
      return controls.profileChoice(
        mode,
        (shown) => this.#show({ ...mode, shown }),
        this.#choose,
        (step) => {
          this.#close();
          this.editSketch(step);
        },
      );
    return html`
      ${controls.depthPreview(view, mode, this.#handle, this.#commit)}
      ${controls.depthControls(mode, {
        issue: this.#preview.issue(mode),
        move: this.#change,
        submit: this.#commit,
        result: this.#result,
        chooseEnd: this.#end,
        ready: this.#preview.ready(mode),
      })}
    `;
  }
}
