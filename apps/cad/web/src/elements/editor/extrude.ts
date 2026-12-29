import type { ViewBody } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing } from "lit";
import type { Step } from "../../design/design";
import { DrawStore } from "../../open/drawing";
import type { CadEditor } from "./editor";
import { type Choice, depthControls, depthPreview, extrudeStatus, profileChoice } from "./extrude-controls";
import {
  available,
  type Depth,
  depthOf,
  type Editing,
  existing,
  extrudeCommand,
  inputOf,
  type PickProfile,
  profile,
} from "./extrude-draft";
import { ExtrudeHandle } from "./extrude-handle";
import { sizeIn } from "./sketch-input";

type Mode = PickProfile | Depth;

/** The active tool owns a temporary drawing. Only commit sends a command to the design. */
export class CadExtrude {
  #mode: Mode | undefined;
  #candidate: readonly ViewBody[] = [];
  #received: Depth | undefined;
  #preview: { readonly draft: Depth; readonly result: Promise<readonly ViewBody[]> } | undefined;
  #scene:
    | {
        readonly base: readonly ViewBody[];
        readonly candidate: readonly ViewBody[];
        readonly bodies: readonly ViewBody[];
      }
    | undefined;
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
  }

  get active() {
    return this.#mode !== undefined;
  }
  get #depth() {
    return this.#mode?.phase === "depth" ? this.#mode : undefined;
  }

  reset() {
    this.#mode = undefined;
    this.#candidate = [];
    this.#received = undefined;
    this.#scene = undefined;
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
    const choices = base.design.steps.flatMap((step) => profile(step, base.design) ?? []);
    this.#show({ phase: "pick", open, base, choices, shown: choices[0] }, ".cad-editor-extrude-profile");
  };

  #choose = ({ step: source, shape }: Choice) => {
    const draft = this.#mode;
    if (draft?.phase !== "pick" || !shape || !this.#valid(draft)) return;
    this.#begin({ phase: "depth", open: draft.open, base: draft.base, source, shape, text: "10 mm" });
  };

  #begin(draft: Depth) {
    this.#show(draft, "#cad-extrude-depth");
    this.#refresh();
  }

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
    this.#refresh();
  };

  async #draw(draft: Depth) {
    if (!this.#valid(draft) || depthOf(draft) === undefined) return [];
    const packet = await draft.open.previewExtrude(draft.base.number, inputOf(draft));
    const drawing = new DrawStore();
    if (packet) drawing.receive(packet);
    return drawing.bodies;
  }

  #refresh() {
    const draft = this.#depth;
    if (!draft || this.#preview || draft.committing) return;
    const result = this.#draw(draft);
    this.#preview = { draft, result };
    void result.then((bodies) => {
      this.#preview = undefined;
      if (this.#depth === draft) {
        this.#received = draft;
        this.#candidate = bodies;
        this.host.requestUpdate();
      } else this.#refresh();
    });
  }

  #build(draft: Depth) {
    if (this.#received === draft) return this.#candidate;
    return this.#preview?.draft === draft ? this.#preview.result : this.#draw(draft);
  }

  #commit = async () => {
    const draft = this.#depth;
    if (!draft || draft.committing) return;
    if (!this.#valid(draft)) return this.#show({ ...draft, issue: "The design changed. Cancel and reopen Extrude." });
    if (depthOf(draft) === undefined)
      return this.#show(
        { ...draft, issue: "Enter a depth greater than zero, for example 10 mm." },
        "#cad-extrude-depth",
      );
    const pending = { ...draft, committing: true };
    this.#show(pending);
    const built = await this.#build(draft);
    if (this.#depth !== pending) return;
    if (!this.#valid(draft)) return this.#show({ ...draft, issue: "The design changed. Cancel and reopen Extrude." });
    if (!built.length) return this.#show({ ...draft, issue: "This profile and depth could not make a solid." });
    const answer = await draft.open.run(extrudeCommand(draft));
    if (this.#depth !== pending) return;
    if (answer?.ok) this.#close();
    else this.#show({ ...draft, issue: "CAD couldn’t finish the extrusion. Your depth is still here." });
  };

  viewBodies(bodies: readonly ViewBody[]) {
    const draft = this.#depth;
    if (!draft || !this.#candidate.length || depthOf(draft) === undefined) return bodies;
    if (this.#scene?.base === bodies && this.#scene.candidate === this.#candidate) return this.#scene.bodies;
    const edited = draft.step && `${draft.step.id}/1`;
    const combined = [...bodies.filter(({ id }) => id !== edited), ...this.#candidate];
    this.#scene = { base: bodies, candidate: this.#candidate, bodies: combined };
    return combined;
  }

  tool() {
    if (this.active)
      return html`<button class="chip" type="button" aria-pressed="true"
      ?disabled=${this.#depth?.committing} @click=${this.cancel}>Cancel Extrude</button>`;
    if (!available(this.host.design)) return nothing;
    return html`<button class="chip cad-editor-extrude-start" type="button"
      ?disabled=${!this.canStart()} @click=${this.#start}>Extrude</button>`;
  }

  status = () => extrudeStatus(this.#mode?.phase === "pick", !!this.#depth?.step);

  render(view: ViewportView | undefined) {
    const mode = this.#mode;
    if (!mode) return nothing;
    if (mode.phase === "pick")
      return profileChoice(
        mode.choices,
        mode.shown,
        (shown) => this.#show({ ...mode, shown }),
        this.#choose,
        (step) => {
          this.#close();
          this.editSketch(step);
        },
      );
    return html`
      ${depthPreview(view, mode.shape, depthOf(mode) ?? 0, this.#handle, !!mode.committing, this.#commit)}
      ${depthControls({
        depth: mode.text,
        units: mode.base.design.units,
        editing: mode.step?.name,
        issue: mode.issue,
        pending: !!mode.committing,
        move: this.#change,
        submit: this.#commit,
      })}
    `;
  }
}
