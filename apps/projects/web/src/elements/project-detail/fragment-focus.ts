import type { LitElement } from "lit";
import { projectFragment } from "./fragments";
import { focusId } from "./ui";

/** Focuses the record an address links to once it is shown. */
export class FragmentFocus {
  pending: string | undefined;
  private restored = false;

  constructor(private readonly host: LitElement) {}

  /** The host may already have returned the page to where the person left it. */
  open(arrived: boolean) {
    const fragment = projectFragment(this.host.ownerDocument);
    this.pending = undefined;
    this.restored = !arrived && !!fragment;
    return fragment;
  }

  /** From here on a link scrolls to its record. */
  release() {
    this.pending = undefined;
    this.restored = false;
  }

  updated() {
    if (this.pending) this.first(this.pending);
  }

  /** Focus the first record that is shown, without scrolling away from a restored position. */
  readonly first = (...ids: string[]) => {
    const top = this.host.ownerDocument.defaultView?.scrollY ?? 0;
    const options = { preventScroll: this.restored && top > 0 };
    const focused = ids.some((id) => focusId(this.host, id, options));
    if (focused) this.release();
    return focused;
  };
}
