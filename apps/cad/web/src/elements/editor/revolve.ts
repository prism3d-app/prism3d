import type { ViewBody, ViewportClick } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { nothing } from "lit";
import type { Step } from "../../design/design";
import type { Picked } from "../../select/parts";
import { pickAt } from "../../select/pick";
import type { CadEditor } from "./editor";
import type { Choice } from "./extrude-controls";
import { available, type Editing } from "./extrude-draft";
import * as controls from "./revolve-controls";
import {
  type AngleDraft,
  type AngleIssue,
  type AxisPick,
  angleOf,
  edgeAxis,
  existingRevolve,
  type RevolveMode,
  revolveCommand,
  sketchChoices,
} from "./revolve-draft";
import { RevolveHandle } from "./revolve-handle";
import { RevolvePreview } from "./revolve-preview";

export class CadRevolve {
  #mode: RevolveMode | undefined;
  #checking = false;
  #submitting = false;
  #dragText: string | undefined;
  readonly #preview = new RevolvePreview(
    () => this.#current(),
    () => this.host.requestUpdate(),
  );
  readonly #handle = new RevolveHandle(
    () => {
      this.#dragText = this.#current()?.text;
    },
    (angle) => this.#change(`${angle} deg`),
    () => void this.#commit(),
    () => {
      if (this.#dragText !== undefined) this.#change(this.#dragText);
    },
  );

  constructor(
    private readonly host: CadEditor,
    private readonly canStart: () => boolean,
  ) {
    host.addEventListener("viewport-click", ({ detail }: CustomEvent<ViewportClick>) => {
      if (!this.choosingEdge) return;
      const view = host.querySelector<ViewportView>("viewport-view");
      const sight = view?.sight;
      const models = host.design?.drawing.selection.models;
      const pick = sight && models && pickAt(models, sight, detail, "edge");
      if (pick) this.pick(pick);
    });
    host.addEventListener("viewport-camera", () => {
      if (this.active) host.requestUpdate();
    });
  }

  get active() {
    return this.#mode !== undefined;
  }

  get choosingEdge() {
    return this.#mode?.phase === "axis" && this.#mode.model;
  }

  pick(part: Picked) {
    const mode = this.#mode;
    if (mode?.phase !== "axis" || !mode.model || !this.#valid(mode)) return false;
    const axis = edgeAxis(mode.open, part);
    if (axis) this.#chooseAxis(axis);
    else this.#show({ ...mode, issue: "Choose a straight edge that CAD can find again." });
    return true;
  }

  #valid({ open, base }: Editing) {
    const revision = open.operationRevision();
    return open === this.host.design && available(open) && revision?.number === base.number;
  }

  #current() {
    const mode = this.#mode;
    return mode?.phase === "angle" && this.#valid(mode) ? mode : undefined;
  }

  reset() {
    this.#mode = undefined;
    this.#checking = this.#submitting = false;
    this.#dragText = undefined;
    this.#preview.reset();
    this.#handle.reset();
  }

  #show(mode: RevolveMode, focus?: string) {
    this.#mode = mode;
    this.host.requestUpdate();
    if (focus)
      void this.host.updateComplete.then(() => {
        if (this.#mode === mode) this.host.querySelector<HTMLElement>(focus)?.focus();
      });
  }

  #start = () => {
    const open = this.host.design;
    if (!available(open) || !this.canStart()) return;
    const base = open.shown.state;
    if (!this.#valid({ open, base })) return;
    const choices = sketchChoices(open);
    this.#show({ phase: "profile", open, base, choices, shown: choices[0] }, ".cad-editor-revolve-choice");
  };

  #chooseProfile = ({ step, shape }: Choice) => {
    const mode = this.#mode;
    if (mode?.phase === "profile" && shape && this.#valid(mode))
      this.#show(
        { phase: "axis", open: mode.open, base: mode.base, profile: { step, shape }, model: false },
        ".cad-editor-revolve-choice, .cad-editor-revolve-model",
      );
  };

  #chooseAxis = (axis: AxisPick) => {
    const mode = this.#mode;
    if (mode?.phase !== "axis" || !this.#valid(mode)) return;
    this.#begin({
      phase: "angle",
      open: mode.open,
      base: mode.base,
      profile: mode.profile,
      axis,
      text: mode.prior?.text ?? "90 deg",
      step: mode.prior?.step,
    });
  };

  #begin(draft: AngleDraft) {
    this.#show(draft, "#cad-revolve-angle");
    this.#preview.refresh();
  }

  #changeAxis = () => {
    const mode = this.#current();
    if (!mode || this.#checking) return;
    this.#show(
      {
        phase: "axis",
        open: mode.open,
        base: mode.base,
        profile: mode.profile,
        model: mode.axis.reference.kind === "edge",
        prior: mode,
      },
      ".cad-editor-revolve-choice, .cad-editor-revolve-model",
    );
  };

  #editable(step: Step) {
    const open = this.host.design;
    if (!available(open) || !this.canStart() || !this.#valid({ open, base: open.shown.state })) return undefined;
    return existingRevolve(open, step);
  }

  canEdit = (step: Step) => !!this.#editable(step);
  edit(step: Step) {
    const draft = this.#editable(step);
    if (draft) this.#begin(draft);
  }

  #change = (text: string) => {
    const draft = this.#current();
    if (!draft || this.#checking || draft.text === text) return;
    this.#show({ ...draft, text, issue: undefined });
    this.#preview.refresh();
  };

  #close = () => {
    if (this.#submitting) return;
    this.reset();
    this.host.requestUpdate();
    void this.host.updateComplete.then(() => {
      if (!this.active) this.host.querySelector<HTMLElement>(".cad-editor-revolve-start")?.focus();
    });
  };

  escape(event: KeyboardEvent) {
    if (event.key !== "Escape" || !this.active) return false;
    this.#close();
    return true;
  }

  #commit = async () => {
    const draft = this.#current();
    if (!draft || this.#checking) return;
    const refusal = (issue: AngleIssue) => {
      this.#checking = this.#submitting = false;
      this.#show({ ...draft, issue }, "#cad-revolve-angle");
    };
    if (angleOf(draft) === undefined) return refusal("angle");
    this.#checking = true;
    this.host.requestUpdate();
    const ready = await this.#preview.check(draft);
    if (this.#mode !== draft) return;
    if (!this.#valid(draft)) return refusal("changed");
    if (!ready) return refusal("axis");
    this.#submitting = true;
    const answer = await draft.open.run(revolveCommand(draft));
    if (this.#mode !== draft) return;
    this.#submitting = false;
    if (answer?.ok) this.#close();
    else refusal("not-saved");
  };

  viewBodies(bodies: readonly ViewBody[]) {
    return this.#preview.view(bodies);
  }

  tool() {
    if (this.active) return controls.tool(this.#start, this.#close, this.#submitting);
    return available(this.host.design) ? controls.tool(this.#start, undefined, !this.canStart()) : nothing;
  }

  status() {
    return controls.status(this.#mode);
  }

  render(view: ViewportView | undefined) {
    return controls.panel(this.#mode, view, {
      point: (shown) => {
        if (this.#mode?.phase === "profile") this.#show({ ...this.#mode, shown });
      },
      profile: this.#chooseProfile,
      useModel: (model) => {
        if (this.#mode?.phase === "axis") this.#show({ ...this.#mode, model, issue: undefined });
      },
      axis: this.#chooseAxis,
      angle: (mode, view) => this.#anglePanel(mode, view),
    });
  }

  #anglePanel(mode: AngleDraft, view: ViewportView | undefined) {
    const valid = this.#valid(mode);
    const issue = valid ? (mode.issue ?? this.#preview.issue(mode)) : "changed";
    const handle = valid ? this.#handle.render(view, mode, angleOf(mode) ?? 90, this.#checking) : nothing;
    return controls.angle(mode, this.#checking, issue, this.#change, this.#commit, this.#changeAxis, handle);
  }
}
