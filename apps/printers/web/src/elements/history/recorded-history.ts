import { type BrowserRuntime, type ReadValue, ResourceController, type Session } from "@prism3d/shared/runtime";
import type { LitElement } from "lit";
import type { HistoryLayout } from "./history-layout";
import { type Channel, forViewer, type PrintGraph, PrintReadError } from "./print-data";
import {
  type Archive,
  archiveResource,
  type PrintPage,
  type PrintRun,
  pageResource,
  type RecordedPrint,
  recordedResource,
  retainedResource,
} from "./recorded-data";

type Source = "retained" | "archive";
type Reading = PrintGraph | Archive;
type Selection = PrintPage | RecordedPrint;
type Failure = "denied" | "changed" | "failed" | "budget" | "not-installed";
type Result =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "budget" }
  | { status: "retained"; graph: PrintGraph }
  | { status: "archive"; archive: Archive };
type View =
  | { status: "loading" | Failure }
  | { status: "list" | "empty"; page: PrintPage }
  | { status: "detail"; print: RecordedPrint; channel: Channel | undefined; result: Result };

function unavailable(read: ReadValue<unknown> | undefined): Failure | "loading" {
  if (read?.status === "signed-out") return "denied";
  if (read?.status === "not-installed") return "not-installed";
  if (read?.status !== "failed") return "loading";
  const reason = read.error instanceof PrintReadError ? read.error.kind : "request";
  return reason === "invalid" || reason === "request" ? "failed" : reason;
}

/** Keep only page cursors and the exact selection across navigation. Back
 * re-reads the originating page instead of restoring a cached private DOM. */
export class RecordedHistory {
  private readonly selection: ResourceController<Selection>;
  private readonly reading: ResourceController<Reading>;
  private session: Session | null | undefined;
  private accessTimer: ReturnType<typeof setInterval> | undefined;
  private readonly cursors: string[] = [];
  private run: PrintRun | undefined;
  private chosen: Channel | undefined;
  private key: string | undefined;
  source: Source = "retained";
  view: View = { status: "loading" };

  constructor(
    private readonly host: LitElement,
    readonly layout: HistoryLayout,
  ) {
    this.selection = new ResourceController(host);
    this.reading = new ResourceController(host);
  }

  clear() {
    clearInterval(this.accessTimer);
    this.host.ownerDocument.defaultView?.removeEventListener("prism3d:refresh-access", this.recheck);
    this.selection.use(undefined, undefined);
    this.releaseReading();
    this.session = undefined;
    this.cursors.length = 0;
    this.run = undefined;
    this.chosen = undefined;
    this.source = "retained";
    this.view = { status: "loading" };
    this.layout.clear();
  }

  private releaseReading() {
    if (this.key) this.reading.use(undefined, undefined);
    this.key = undefined;
    this.layout.resetPlot();
  }

  private navigate(run?: PrintRun) {
    this.view = { status: "loading" };
    this.run = run;
    this.chosen = undefined;
    this.source = "retained";
    this.releaseReading();
    this.selection.use(undefined, undefined);
    this.host.requestUpdate();
  }

  open = (run: PrintRun) => {
    this.layout.focus = "title";
    this.navigate(run);
  };

  page = (before: string | null) => {
    if (before) this.cursors.push(before);
    else this.cursors.pop();
    this.layout.focus = "title";
    this.navigate();
  };

  get hasNewer() {
    return this.cursors.length > 0;
  }

  get inRun() {
    return !!this.run;
  }

  list = () => {
    this.layout.focus = this.run?.job_id ?? "title";
    this.navigate();
  };

  close = () => {
    this.host.dispatchEvent(new Event("printers-history-close", { bubbles: true, composed: true }));
  };

  escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    if (!this.run || this.view.status === "denied") this.close();
    else if (this.source === "archive" && this.view.status === "detail") this.switchSource();
    else this.list();
  };

  switchSource = () => {
    this.source = this.source === "archive" ? "retained" : "archive";
    this.layout.focus = this.source === "retained" ? "archive" : "title";
    this.releaseReading();
    this.host.requestUpdate();
  };

  choose = (channel: Channel) => {
    this.chosen = channel;
    this.host.requestUpdate();
  };

  retry = () => {
    this.layout.focus = "title";
    if (this.view.status === "detail") this.reading.retry();
    else this.selection.retry();
  };

  private recheck = () => this.selection.retry();

  private watchAccess(session: Session | null) {
    this.clear();
    this.session = session;
    if (!session) return;
    // A quiet, connected stream need not send any job events when a
    // viewer loses access. Recheck the page or exact run, not Storage.
    this.accessTimer = setInterval(this.recheck, 30_000);
    this.host.ownerDocument.defaultView?.addEventListener("prism3d:refresh-access", this.recheck);
  }

  update(runtime: BrowserRuntime) {
    if (runtime.session !== this.session) this.watchAccess(runtime.session);
    if (!this.selection.value) {
      const resource = this.run ? recordedResource(this.run) : pageResource(this.cursors.at(-1) ?? null);
      this.selection.use(runtime, forViewer<Selection>(runtime.session, resource));
    }
    const previous = this.view.status;
    this.view = this.resolve(runtime);
    if (previous !== this.view.status && ["denied", "changed", "failed", "not-installed"].includes(this.view.status))
      this.layout.focus = "alert";
  }

  private resolve(runtime: BrowserRuntime): View {
    const read = this.selection.value;
    if (read?.status !== "ready") {
      this.releaseReading();
      return { status: unavailable(read) };
    }
    if (read.refreshing && this.run) return this.checking();
    // Don't restore a cached page on Back before it is rechecked.
    if (read.refreshing && this.view.status === "loading") return { status: "loading" };
    if ("prints" in read.data) return { status: read.data.prints.length ? "list" : "empty", page: read.data };
    return this.selectChannel(runtime, read.data);
  }

  private checking(): View {
    // Drop the rendered detail and cancel an unfinished read. Don't download a
    // verified archive on every card update: only a successful check of the
    // same job and channel can expose the runtime's one-visit answer again.
    if (this.view.status === "detail") this.layout.rememberFocus();
    if (this.reading.value?.status !== "ready") this.releaseReading();
    return { status: "loading" };
  }

  private selectChannel(runtime: BrowserRuntime, print: RecordedPrint): View {
    const choice = this.chosen;
    const channel = choice
      ? print.channels.find((c) => c.id === choice.id && c.capability === choice.capability)
      : print.channels[0];
    if (!channel) {
      this.releaseReading();
      if (choice) return { status: "changed" };
      return { status: "detail", print, channel, result: { status: "loading" } };
    }
    this.chosen = channel;
    return this.detail(runtime, print, channel);
  }

  private detail(runtime: BrowserRuntime, print: RecordedPrint, channel: Channel): View {
    const resource = this.source === "archive" ? archiveResource(print, channel) : retainedResource(print, channel);
    const key = JSON.stringify(resource.key);
    if (key !== this.key) {
      this.releaseReading();
      this.key = key;
      this.reading.use(runtime, forViewer<Reading>(runtime.session, resource));
    }
    const read = this.reading.value;
    if (read?.status !== "ready") {
      const status = unavailable(read);
      if (status === "denied" || status === "changed" || status === "not-installed") return { status };
      return { status: "detail", print, channel, result: { status } };
    }
    return { status: "detail", print, channel, result: this.result(read) };
  }

  private result(read: Extract<ReadValue<Reading>, { status: "ready" }>): Result {
    if ("state" in read.data) {
      if (read.refreshing) return { status: "loading" };
      return { status: "archive", archive: read.data };
    }
    if (read.refreshing && !this.sameGraph(read.data)) return { status: "loading" };
    return { status: "retained", graph: read.data };
  }

  private sameGraph(graph: PrintGraph) {
    return this.view.status === "detail" && this.view.result.status === "retained" && this.view.result.graph === graph;
  }
}
