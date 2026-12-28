import { ResourceController, runtimeFor, type Session } from "@prism3d/shared/runtime";
import { html, LitElement, nothing, type PropertyValues } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { deviceContent, deviceState } from "./device-view";
import {
  type History,
  type HistoryRange,
  type HistoryUnit,
  type HistoryView,
  historyResource,
  historyView,
} from "./history-data";
import { HistoryLayout } from "./history-layout";
import { LivePrint, type PrintView } from "./live-print";
import { printContent } from "./print-view";
import { RecordedHistory } from "./recorded-history";
import { recordedView } from "./recorded-view";
import "./history.css";

const RANGES: readonly { range: HistoryRange; label: string }[] = [
  { range: "6h", label: "6 h" },
  { range: "24h", label: "24 h" },
  { range: "48h", label: "48 h" },
  { range: "7d", label: "7 d" },
];

class PrintersHistory extends LitElement {
  static override properties = {
    printerId: { attribute: "printer-id" },
    series: {},
    name: {},
    unit: {},
    printReadings: { attribute: "print-readings", type: Boolean },
    printStart: { attribute: "print-start" },
    paused: { type: Boolean },
    recorded: { type: Boolean },
  };

  declare printerId: string | null;
  declare series: string | null;
  declare name: string | null;
  declare unit: HistoryUnit | null;
  declare printReadings: boolean;
  declare printStart: string | null;
  declare paused: boolean;
  declare recorded: boolean;

  private readonly layout = new HistoryLayout(this);
  private readonly records = new RecordedHistory(this, this.layout);
  private readonly resource = new ResourceController<History>(this);
  private readonly live = new LivePrint(this);
  private print: PrintView | undefined;
  private focusAlert = false;
  private restricted = false;
  private readonly printButton = createRef<HTMLButtonElement>();
  private readonly dayButton = createRef<HTMLButtonElement>();
  private range: HistoryRange = "print";
  private watchedRange: HistoryRange | undefined;
  private session: Session | null = null;
  private view: HistoryView = { status: "loading" };
  private focusDay = false;

  protected override createRenderRoot() {
    return this;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.records.clear();
    this.resource.use(undefined, undefined);
    this.live.stop(true);
    this.print = undefined;
    this.watchedRange = undefined;
    this.range = "print";
    this.view = { status: "loading" };
    this.session = null;
  }

  protected override willUpdate(changed: PropertyValues<this>) {
    if (!this.isConnected) return;
    const runtime = runtimeFor(this.ownerDocument);
    this.resetScope(changed, runtime.session);
    if (this.recorded) {
      this.records.update(runtime);
      return;
    }
    if (this.printReadings && this.range === "print" && this.printerId && this.series) {
      this.showPrint(this.live.read(runtime, this.printerId, this.series, this.printStart));
      return;
    }
    this.showDevice(runtime);
  }

  private resetScope(changed: PropertyValues<this>, session: Session | null) {
    if (changed.has("recorded")) {
      this.resource.use(undefined, undefined);
      this.records.clear();
      this.print = undefined;
    }
    const scopeChanged = (["recorded", "printerId", "series", "printReadings"] as const).some((key) =>
      changed.has(key),
    );
    if (scopeChanged) this.watchedRange = undefined;
    if (scopeChanged || session !== this.session) {
      this.session = session;
      this.live.stop(true);
      this.view = { status: "loading" };
      this.layout.pointer = undefined;
    }
    if (changed.has("printStart")) this.live.stop(true);
  }

  private showDevice(runtime: ReturnType<typeof runtimeFor>) {
    this.live.stop(false);
    this.print = undefined;
    this.readRange(runtime);
    // The API's "print" answer already spans 24 h without a job. Choose the explicit range
    // so that a job starting later is offered without replacing the graph unasked.
    if (this.range === "print" && this.view.data?.job_started === null) {
      this.range = "24h";
      this.layout.pointer = undefined;
      this.readRange(runtime);
    }
    this.focusDay = !this.hasJob && this.printButton.value === this.ownerDocument.activeElement;
  }

  protected override updated() {
    if (!this.isConnected) return;
    if (this.recorded) return this.layout.updated(this.records.view.status);
    this.layout.observe(this);
    this.reportAccess();
    if (this.focusDay) this.dayButton.value?.focus();
    if (this.focusAlert) this.querySelector<HTMLElement>('[role="alert"]')?.focus();
    this.focusDay = this.focusAlert = false;
  }

  private reportAccess() {
    const status = this.print?.status ?? this.view.status;
    // A missing legacy device graph is not a denial of the surrounding
    // reading or controls. Only print-aware panels follow this access signal.
    const restricted = this.printReadings === true && !this.canBrowse;
    if (restricted !== this.restricted && (restricted || ["ready", "idle", "choose"].includes(status))) {
      this.restricted = restricted;
      this.dispatchEvent(new CustomEvent("printers-history-restricted", { bubbles: true, detail: restricted }));
    }
  }

  private showPrint(next: PrintView) {
    if (this.resource.value) this.resource.use(undefined, undefined);
    this.watchedRange = undefined;
    this.view = { status: "loading" };
    this.focusAlert =
      (next.status === "denied" || next.status === "signed-out" || next.status === "changed") &&
      next.status !== this.print?.status;
    if (next.status !== "ready" || this.print?.status !== "ready" || next.channel !== this.print.channel)
      this.layout.pointer = undefined;
    this.print = next;
  }

  private readRange(runtime: ReturnType<typeof runtimeFor>) {
    if (this.watchedRange !== this.range) {
      this.watchedRange = this.range;
      const { printerId, series } = this;
      if (printerId && series) this.resource.use(runtime, historyResource(printerId, series, this.range));
      else this.resource.use(undefined, undefined);
    }
    this.view = historyView(this.resource.value, this.view.data);
  }

  private get hasJob() {
    return this.printReadings || this.view.data?.job_started != null;
  }

  private select(range: HistoryRange) {
    if (range === this.range) return;
    this.range = range;
    this.layout.pointer = undefined;
    this.requestUpdate();
  }

  private rangeButton(range: HistoryRange, label: string) {
    const selection = this.range === "print" && !this.hasJob ? "24h" : this.range;
    return html`<button type="button" class=${this.printReadings ? "chip" : "printers-history-range-button"}
      ${range === "print" ? ref(this.printButton) : range === "24h" ? ref(this.dayButton) : nothing}
      aria-pressed=${selection === range ? "true" : "false"} @click=${() => this.select(range)}>${label}</button>`;
  }

  protected override render() {
    if (this.recorded) return recordedView(this.records);
    return this.panel();
  }

  private get canBrowse() {
    return (
      this.printReadings &&
      !["denied", "signed-out", "changed", "unavailable"].includes(this.print?.status ?? this.view.status)
    );
  }

  private panel() {
    const unit = this.unit === "%" ? "%" : "°";
    const name = this.name ?? this.series ?? "Readings";
    const plot = this.layout.plot(name);
    return html`<section class="printers-history-section" aria-label="History" data-history-state=${this.print?.status ?? deviceState(this.view)}>
      <div class="printers-history-head">
        <h5 class="printers-history-heading">${this.printReadings && !this.print ? `${name} · Device history` : "History"}</h5>
        <fieldset class="printers-history-range" ?disabled=${this.print?.status === "denied" || this.print?.status === "signed-out"}>
          <legend class="printers-history-visually-hidden">Range</legend>
          ${this.hasJob ? this.rangeButton("print", "This print") : nothing}
          ${RANGES.map(({ range, label }) => this.rangeButton(range, label))}
        </fieldset>
      </div>
      ${this.print ? printContent(this.print, this.live, this.paused, plot) : deviceContent(this.view, name, unit, plot)}
      ${this.canBrowse ? html`<button type="button" class="chip" @click=${this.openHistory}>Print history</button>` : nothing}
    </section>`;
  }

  private openHistory() {
    this.dispatchEvent(new Event("printers-history-open", { bubbles: true, composed: true }));
  }
}

export { PrintersHistory as element };
