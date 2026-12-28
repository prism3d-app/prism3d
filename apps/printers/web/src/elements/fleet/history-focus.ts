import type { LitElement, ReactiveController } from "lit";

/** Restore immediately from the cached fleet, then follow its return refresh
 * only while the user has not moved focus elsewhere. */
export class HistoryFocus implements ReactiveController {
  opener: HTMLButtonElement | undefined;
  private focused: HTMLElement | null = null;
  private frame: number | undefined;

  constructor(private readonly host: LitElement) {
    host.addController(this);
  }

  hostDisconnected() {
    this.clear();
  }

  private clear() {
    if (this.frame !== undefined) this.host.ownerDocument.defaultView?.cancelAnimationFrame(this.frame);
    this.frame = undefined;
    this.opener = undefined;
    this.focused = null;
  }

  hostUpdate() {
    if (this.focused?.isConnected && this.host.ownerDocument.activeElement !== this.focused) this.clear();
  }

  hostUpdated() {
    if ((!this.opener && !this.focused) || this.frame !== undefined) return;
    // The card and its reading tiles render after their parent fleet.
    this.frame = this.host.ownerDocument.defaultView?.requestAnimationFrame(() => {
      this.frame = undefined;
      this.restore();
    });
  }

  private restore() {
    const { activeElement, body } = this.host.ownerDocument;
    if (activeElement !== body && activeElement !== this.focused) return this.clear();
    if (this.opener && !this.host.contains(this.opener)) this.opener = undefined;
    this.focused =
      this.opener ??
      this.host.querySelector<HTMLElement>(".printers-fleet-history") ??
      this.host.querySelector<HTMLElement>(".printers-fleet-heading h1");
    if (activeElement !== this.focused) this.focused?.focus();
  }
}
