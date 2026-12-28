import type { ReactiveController, ReactiveControllerHost } from "lit";

/** Matches the width at which other pages change to their phone layout. */
const phone = "(width < 720px)";

/** Follows whether the window is too narrow for CAD. */
export class ScreenSize implements ReactiveController {
  isPhone = false;
  #query: MediaQueryList | undefined;

  constructor(
    private readonly host: ReactiveControllerHost & HTMLElement,
    private readonly changed: () => void,
  ) {
    host.addController(this);
  }

  hostConnected() {
    this.#query = this.host.ownerDocument.defaultView?.matchMedia(phone);
    this.#query?.addEventListener("change", this.#read);
    this.#read();
  }

  hostDisconnected() {
    this.#query?.removeEventListener("change", this.#read);
  }

  #read = () => {
    this.isPhone = this.#query?.matches ?? false;
    this.host.requestUpdate();
    this.changed();
  };
}
