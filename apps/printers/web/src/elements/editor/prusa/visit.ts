import type { BrowserRuntime, ReadValue } from "@prism3d/shared/runtime";
import type { EditorHost } from "../local";
import { type Accounts, accountsResource } from "./api";

/** Recheck the profile on return. Leaving the page also retires submitted receipts. */
export class AccountVisit {
  private read: ReturnType<BrowserRuntime["watch"]> | undefined;
  private pending: AbortController | undefined;

  constructor(
    private readonly host: EditorHost,
    private readonly reset: (reason: "refresh" | "leave") => void,
    private readonly receive: (value: ReadValue<Accounts>) => void,
  ) {
    const win = host.document.defaultView;
    win?.addEventListener("focus", this.refresh);
    win?.addEventListener("pagehide", this.leave);
    win?.addEventListener("pageshow", this.restored);
    host.document.addEventListener("visibilitychange", this.refresh);
  }

  get signal() {
    return this.pending?.signal;
  }

  refresh = () => {
    this.suspend("refresh");
    if (this.host.document.hidden || !this.host.runtime.session) return;
    this.pending = new AbortController();
    this.read = this.host.runtime.watch(accountsResource(), this.receive);
  };

  private restored = (event: PageTransitionEvent) => {
    if (event.persisted) this.refresh();
  };

  private leave = () => this.suspend("leave");

  private suspend(reason: "refresh" | "leave") {
    this.pending?.abort();
    this.read?.unsubscribe();
    this.pending = this.read = undefined;
    this.reset(reason);
  }

  dispose() {
    this.leave();
    const win = this.host.document.defaultView;
    win?.removeEventListener("focus", this.refresh);
    win?.removeEventListener("pagehide", this.leave);
    win?.removeEventListener("pageshow", this.restored);
    this.host.document.removeEventListener("visibilitychange", this.refresh);
  }
}
