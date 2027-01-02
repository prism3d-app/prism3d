import type { Depth } from "./extrude-draft";
import type { Side } from "./extrude-extent";
import { ExtrudeHandle } from "./extrude-handle";
import { sizeIn } from "./sketch-input";

/** One pointer can resize one side at a time. Cancel restores that side's formula, not its rounded length. */
export class DepthHandles {
  #drag: { readonly side: Side; readonly text: string } | undefined;
  readonly first = this.#handle("text");
  readonly second = this.#handle("opposite");

  constructor(
    private readonly draft: () => Depth | undefined,
    private readonly change: (text: string, side: Side) => void,
    private readonly submit: () => void,
  ) {}

  get active() {
    return this.#drag !== undefined;
  }

  reset() {
    this.#drag = undefined;
    this.first.reset();
    this.second.reset();
  }

  #at(side: Side, mm: number) {
    const draft = this.draft();
    if (draft) this.change(sizeIn(mm, draft.base.design.units), side);
  }

  #handle(side: Side) {
    return new ExtrudeHandle(
      () => {
        const text = this.draft()?.[side];
        if (this.#drag || text === undefined) return false;
        this.#drag = { side, text };
        return true;
      },
      (mm) => this.#at(side, mm),
      (mm) => {
        this.#drag = undefined;
        this.#at(side, mm);
        this.submit();
      },
      () => {
        const drag = this.#drag;
        if (drag?.side === side) this.change(drag.text, side);
        this.#drag = undefined;
      },
    );
  }
}
