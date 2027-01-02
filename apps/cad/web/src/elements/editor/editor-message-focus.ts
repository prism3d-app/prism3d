import type { ReactiveController, ReactiveControllerHost } from "lit";

/** If an editor message disappears while focused, return focus to a visible control or heading. */
export class EditorMessageFocus implements ReactiveController {
  #hadFocus = false;

  constructor(private readonly host: ReactiveControllerHost & HTMLElement) {
    host.addController(this);
  }

  hostUpdate() {
    const { activeElement } = this.host.ownerDocument;
    this.#hadFocus = this.host.contains(activeElement) && Boolean(activeElement?.closest(".cad-editor-messages"));
  }

  hostUpdated() {
    if (!this.#hadFocus || this.host.contains(this.host.ownerDocument.activeElement)) return;
    const next =
      this.host.querySelector<HTMLElement>(".cad-editor-messages button") ??
      this.host.querySelector<HTMLElement>(".cad-editor-app");
    next?.focus();
  }
}
