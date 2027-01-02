import type { LitElement, ReactiveController } from "lit";
import type { FleetReturn } from "../../fleet-data/fleet";

/** Restore immediately from the cached fleet, then follow its return refresh
 * only while the user has not moved focus elsewhere. */
export class ReturnFocus implements ReactiveController {
  target: FleetReturn["focus"];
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
    this.target = undefined;
    this.focused = null;
  }

  hostUpdate() {
    if (this.focused?.isConnected && this.host.ownerDocument.activeElement !== this.focused) this.clear();
  }

  hostUpdated() {
    if ((!this.target && !this.focused) || this.frame !== undefined) return;
    // The card and its reading tiles render after their parent fleet.
    this.frame = this.host.ownerDocument.defaultView?.requestAnimationFrame(() => {
      this.frame = undefined;
      this.restore();
    });
  }

  private restore() {
    const { activeElement, body } = this.host.ownerDocument;
    if (activeElement !== body && activeElement !== this.focused) return this.clear();
    const { opener, fallback } = this.target ?? {};
    this.focused =
      (opener && this.host.contains(opener) ? opener : undefined) ??
      (fallback ? this.host.querySelector<HTMLElement>(fallback) : undefined) ??
      this.host.querySelector<HTMLElement>(".printers-fleet-heading h1");
    if (activeElement !== this.focused) this.focused?.focus();
  }
}
