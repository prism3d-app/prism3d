import type { ReactiveController, ReactiveControllerHost } from "lit";

/** Refresh date-dependent reads at the UTC date boundary, also after sleep. */
export class CalendarRefresh implements ReactiveController {
  private date = "";
  private timer: ReturnType<typeof setTimeout> | undefined;
  private listeners: AbortController | undefined;

  constructor(
    private readonly host: ReactiveControllerHost & HTMLElement,
    private readonly refresh: () => void,
  ) {
    host.addController(this);
  }

  hostConnected() {
    this.listeners = new AbortController();
    const options = { signal: this.listeners.signal };
    this.host.ownerDocument.addEventListener("visibilitychange", this.checkDate, options);
    this.host.ownerDocument.defaultView?.addEventListener("pageshow", this.checkDate, options);
    this.date = "";
    this.checkDate();
  }

  hostDisconnected() {
    this.listeners?.abort();
    clearTimeout(this.timer);
  }

  private checkDate = () => {
    clearTimeout(this.timer);
    const now = new Date();
    const date = now.toISOString().slice(0, 10);
    if (this.date && this.date !== date) this.refresh();
    this.date = date;
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    this.timer = setTimeout(this.checkDate, midnight - now.getTime());
  };
}
