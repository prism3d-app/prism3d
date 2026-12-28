import type { LitElement } from "lit";
import { editorLinkId, returnEditor } from "./editor-links";
import { projectFragment } from "./fragments";
import { focusId } from "./ui";

/** Focuses the record an address links to once it is shown. */
export class FragmentFocus {
  pending: string | undefined;
  private restored = false;
  private trigger: string | undefined;

  constructor(private readonly host: LitElement) {}

  /** The host may already have returned the page to where the person left it. */
  open(arrived: boolean) {
    const fragment = projectFragment(this.host.ownerDocument);
    this.pending = undefined;
    this.restored = !arrived && !!fragment;
    const editor = this.restored ? returnEditor(this.host.ownerDocument) : undefined;
    this.trigger = editor && fragment?.kind === "revision" ? editorLinkId(editor, fragment.anchor) : undefined;
    return fragment;
  }

  /** From here on a link scrolls to its record. */
  release() {
    this.pending = undefined;
    this.restored = false;
    this.trigger = undefined;
  }

  updated() {
    if (!this.pending) return;
    if (this.trigger && focusId(this.host, this.trigger, { preventScroll: true })) this.release();
    else this.first(this.pending);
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
