import { runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing, render } from "lit";
import { cache } from "lit/directives/cache.js";
import { keyed } from "lit/directives/keyed.js";
import { ref } from "lit/directives/ref.js";
import { until } from "lit/directives/until.js";
import { watchCameraSession } from "../../camera/playback";
import type { FittedVisit } from "../../fleet-data/fitted-parts";
import type { FleetReturn } from "../../fleet-data/fleet";
import { publication } from "../../fleet-data/publication";
import "./workshop.css";

type Editor = { mode: "add" | "prusa-return" } | { mode: "edit" | "link"; id: string };
type View =
  | Editor
  | { mode: "history"; opener: HTMLButtonElement; content: ReturnType<typeof until> }
  | ({ mode: "fitted" } & FittedVisit);

/** Route layout. Each publication owns its data and controls. */
class PrintersWorkshop extends LitElement {
  static override properties = { prusaReturn: { attribute: "prusa-return", type: Boolean } };
  declare prusaReturn: boolean;
  private view: View | undefined;
  private stopSession: (() => void) | undefined;

  constructor() {
    super();
    this.prusaReturn = false;
  }

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.stopSession = watchCameraSession(runtimeFor(this.ownerDocument), () => {
      this.view = undefined;
      this.requestUpdate();
    });
    this.requestUpdate();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.stopSession?.();
    this.stopSession = undefined;
    this.view = undefined;
    // Even an immediate reattachment must not reconnect a previous visit's publications.
    render(nothing, this, this.renderOptions);
  }

  private open = (event: CustomEvent<Editor>) => {
    this.view = event.detail;
    this.requestUpdate();
  };

  private openHistory = (event: CustomEvent<{ opener: HTMLButtonElement }>) => {
    this.view = {
      mode: "history",
      opener: event.detail.opener,
      content: until(this.historyView(), this.historyStatus("loading")),
    };
    this.requestUpdate();
  };

  private openFitted = (event: CustomEvent<FittedVisit>) => {
    this.view = { mode: "fitted", ...event.detail };
    this.requestUpdate();
  };

  private closeFitted = () => {
    if (this.view?.mode === "fitted") this.returnToFleet({ focus: { opener: this.view.opener } });
  };

  private close = (event: CustomEvent<{ notice?: string } | undefined>) => this.returnToFleet(event.detail);
  private closeHistory = (event: Event) => {
    if (event instanceof KeyboardEvent && event.key !== "Escape") return;
    if (this.view?.mode === "history")
      this.returnToFleet({ focus: { opener: this.view.opener, fallback: ".printers-fleet-history" } });
  };

  private returnToFleet(detail: FleetReturn | undefined) {
    this.prusaReturn = false;
    this.view = undefined;
    this.requestUpdate();
    void this.updateComplete.then(() => {
      const fleet = this.querySelector("printers-fleet");
      fleet?.dispatchEvent(new CustomEvent("printers-fleet-return", { detail }));
    });
  }

  protected override render() {
    if (!this.isConnected) return nothing;
    const session = runtimeFor(this.ownerDocument).session;
    if (!session) return nothing;
    const view: View | undefined = this.view ?? (this.prusaReturn ? { mode: "prusa-return" } : undefined);
    return keyed(
      session,
      html`<div class="printers-workshop-view" @printer-editor-open=${this.open} @printer-editor-close=${this.close}
        @printers-history-open=${this.openHistory} @printers-history-close=${this.closeHistory}
        @printers-fitted-open=${this.openFitted} @printers-fitted-close=${this.closeFitted}>
        ${cache(view ? nothing : html`${publication(this, "printers-fleet")}`)}
        ${view ? this.destination(view) : nothing}
      </div>`,
    );
  }

  private destination(view: View) {
    if (view.mode === "history") return view.content;
    if (view.mode === "fitted")
      return publication(this, "printers-parts", { properties: { fittedPrinter: view.printer } });
    return publication(this, "printers-editor", {
      attributes: { mode: view.mode, "printer-id": "id" in view ? view.id : undefined },
    });
  }

  private async historyView() {
    try {
      const history = await runtimeFor(this.ownerDocument).place("printers", "printers-history");
      history.toggleAttribute("recorded", true);
      return history;
    } catch {
      return this.historyStatus("failed");
    }
  }

  private historyStatus(state: "loading" | "failed") {
    const failed = state === "failed";
    return html`<p role=${failed ? "alert" : "status"}>
      ${failed ? "Print history could not load. Reload the page to try again." : "Loading print history…"}
    </p>
    <button type="button" data-action="secondary" ${ref(this.focusClose)}
      @click=${this.closeHistory} @keydown=${this.closeHistory}>Close</button>`;
  }

  private focusClose(button: Element | undefined) {
    if (button instanceof HTMLElement) queueMicrotask(() => button.focus());
  }
}

export { PrintersWorkshop as element };
