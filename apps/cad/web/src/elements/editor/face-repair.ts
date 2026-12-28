import type { ReactiveController } from "lit";
import { DrawStore } from "../../open/drawing";
import type { OpenDesign } from "../../open/open-design";
import { flatFace } from "../../select/face";
import type { Picked } from "../../select/parts";
import type { CadEditor } from "./editor";

interface Offer {
  readonly name: string;
  readonly step: string;
  readonly field: string;
  readonly seen: number;
}

interface Choice {
  readonly design: OpenDesign;
  readonly offer: Offer;
}

type Active = Choice &
  ({ readonly phase: "preparing" } | { readonly phase: "choosing" | "applying"; readonly drawing: DrawStore });

export class FaceRepair implements ReactiveController {
  #active: Active | undefined;
  #problem: (Choice & { readonly reason: "preview" | "face" }) | undefined;
  #focus: "start" | "cancel" | undefined;

  constructor(private readonly host: CadEditor) {
    host.addController(this);
  }

  get offer(): Offer | undefined {
    const design = this.host.design;
    if (!design || design.editing?.readOnly) return undefined;
    const { repair, state, unavailable, isBuilding, isPaused, stopped } = design.shown;
    if (!repair || unavailable || isBuilding || isPaused || stopped) return undefined;
    const step = state.design.steps.find(({ id }) => id === repair.step);
    return step && { ...repair, name: step.name, seen: state.number };
  }

  get phase() {
    return this.#active?.phase;
  }

  get drawing() {
    const active = this.#active;
    return active && active.phase !== "preparing" ? active.drawing : undefined;
  }

  get problem() {
    return this.#problem?.reason;
  }

  #isCurrent({ design, offer }: Choice) {
    const current = this.offer;
    return (
      design === this.host.design &&
      current?.seen === offer.seen &&
      current.step === offer.step &&
      current.field === offer.field
    );
  }

  hostUpdate() {
    if (this.#active && !this.#isCurrent(this.#active)) this.#active = undefined;
    if (this.#problem && !this.#isCurrent(this.#problem)) this.#problem = undefined;
  }

  hostUpdated() {
    const focus = this.#focus;
    if (!focus) return;
    this.#focus = undefined;
    this.host.querySelector<HTMLButtonElement>(`.cad-editor-repair-${focus}`)?.focus();
  }

  hostDisconnected() {
    this.#active = undefined;
    this.#problem = undefined;
    this.#focus = undefined;
  }

  start = () => {
    const { design } = this.host;
    const offer = this.offer;
    if (!design || !offer || this.#active) return;
    const active: Active = { phase: "preparing", design, offer };
    this.#active = active;
    this.#problem = undefined;
    this.#focus = "cancel";
    this.host.requestUpdate();
    void design.prepareFaceRepair(offer.seen).then(
      (packet) => this.#ready(active, packet),
      () => this.#ready(active, undefined),
    );
  };

  #ready(active: Active, packet: Awaited<ReturnType<OpenDesign["prepareFaceRepair"]>>) {
    if (this.#active !== active || !this.#isCurrent(active)) return;
    const drawing = new DrawStore();
    drawing.receive(packet);
    if (drawing.status !== "ready") {
      this.#active = undefined;
      this.#problem = { design: active.design, offer: active.offer, reason: "preview" };
      this.#focus = "start";
    } else {
      for (const { id } of drawing.bodies) {
        if (active.design.drawing.isHidden(id)) drawing.setHidden(id, true);
      }
      drawing.selection.request("face");
      this.#active = { ...active, phase: "choosing", drawing };
    }
    this.host.requestUpdate();
  }

  cancel = () => {
    if (!this.#active || this.#active.phase === "applying") return false;
    this.#active = undefined;
    this.#problem = undefined;
    this.#focus = "start";
    this.host.requestUpdate();
    return true;
  };

  allows(part: Picked | undefined) {
    return this.phase === "choosing" && flatFace(this.drawing?.selection.models ?? [], part) !== undefined;
  }

  pick(part: Picked | undefined) {
    const active = this.#active;
    if (active?.phase !== "choosing" || !part || !this.allows(part) || !this.#isCurrent(active)) return;
    const { design, offer } = active;
    const pending: Active = { ...active, phase: "applying" };
    this.#active = pending;
    this.#problem = undefined;
    this.host.requestUpdate();
    void design.replaceFace(offer.seen, { body: part.body, index: part.index }).then(
      (outcome) => this.#answered(pending, outcome?.ok === true),
      () => this.#answered(pending, false),
    );
  }

  #answered(pending: Active, ok: boolean) {
    if (this.#active !== pending) return;
    if (ok || !this.#isCurrent(pending) || pending.phase === "preparing") this.#active = undefined;
    else {
      this.#active = { ...pending, phase: "choosing" };
      this.#problem = { design: pending.design, offer: pending.offer, reason: "face" };
    }
    this.host.requestUpdate();
  }
}
