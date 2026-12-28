import { type BrowserRuntime, ResourceController } from "@prism3d/shared/runtime";
import type { ReactiveControllerHost } from "lit";
import {
  type Channel,
  currentResource,
  forViewer,
  graphResource,
  type PrintGraph,
  PrintReadError,
  type PrintSelection,
} from "./print-data";

type Selected = {
  print: PrintSelection;
  channel: Channel;
};

export type PrintView =
  | { status: "loading" | "idle" | "signed-out" | "not-installed" | "denied" | "changed" | "failed" }
  | { status: "choose"; print: PrintSelection }
  | ({ status: "loading" | "failed" | "budget" } & Selected)
  | ({ status: "ready"; graph: PrintGraph; age: number | null } & Selected);

function failure(error: Error): "denied" | "changed" | "budget" | "failed" {
  if (error instanceof PrintReadError && error.kind !== "request" && error.kind !== "invalid") return error.kind;
  return "failed";
}

function key(channel: Pick<Channel, "id" | "capability">) {
  return `${channel.capability}:${channel.id}`;
}

/** Only a verified current selection may start a graph read. A device
 * range, a different session or a changed attempt releases the old reader. */
export class LivePrint {
  private readonly current: ResourceController<PrintSelection | null>;
  private readonly graph: ResourceController<PrintGraph>;
  private watching = false;
  private graphKey: string | undefined;
  private choice: { job: string; channel: string } | undefined;
  private timed: PrintGraph | undefined;
  private received = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  table = false;

  constructor(private readonly host: ReactiveControllerHost) {
    this.current = new ResourceController(host);
    this.graph = new ResourceController(host);
  }

  stop(forget: boolean) {
    if (this.watching) this.current.use(undefined, undefined);
    this.watching = false;
    this.stopGraph();
    if (forget) this.choice = undefined;
  }

  private stopGraph() {
    if (this.graphKey) this.graph.use(undefined, undefined);
    this.graphKey = undefined;
    this.table = false;
    this.clock(undefined);
  }

  private clock(graph: PrintGraph | undefined) {
    if (graph === this.timed) return;
    this.timed = graph;
    this.received = performance.now();
    clearInterval(this.timer);
    if (graph?.age_seconds != null) this.timer = setInterval(() => this.host.requestUpdate(), 1000);
  }

  choose(print: PrintSelection, channel: Channel) {
    this.choice = { job: print.job_id, channel: key(channel) };
    this.host.requestUpdate();
  }

  toggle = () => {
    this.table = !this.table;
    this.host.requestUpdate();
  };

  retry = () => {
    this.stopGraph();
    this.current.retry();
  };

  read(runtime: BrowserRuntime, printer: string, series: string, start: string | null): PrintView {
    if (!this.watching) this.watch(runtime, printer, series, start);
    const current = this.current.value;
    if (current?.status !== "ready") {
      this.stopGraph();
      if (current?.status === "failed") {
        const status = failure(current.error);
        return { status: status === "budget" ? "failed" : status };
      }
      return { status: current?.status ?? "loading" };
    }
    // A retry or fresh visit must not open a graph from the selection
    // being rechecked. An existing reader can refresh in place.
    if (current.refreshing && !this.graphKey) return { status: "loading" };
    if (!current.data) {
      this.stopGraph();
      return { status: "idle" };
    }
    return this.select(runtime, current.data);
  }

  private watch(runtime: BrowserRuntime, printer: string, series: string, start: string | null) {
    this.watching = true;
    const resource = currentResource(printer, series);
    this.current.use(runtime, forViewer(runtime.session, { ...resource, key: [...resource.key, start] }));
  }

  private select(runtime: BrowserRuntime, print: PrintSelection): PrintView {
    if (this.choice?.job !== print.job_id) this.choice = undefined;
    const chosen = this.choice?.channel ?? (print.preferred && key(print.preferred));
    const channel = print.channels.find((option) => key(option) === chosen);
    if (!channel) {
      this.stopGraph();
      return { status: "choose", print };
    }
    return this.readGraph(runtime, { print, channel });
  }

  private readGraph(runtime: BrowserRuntime, selection: Selected): PrintView {
    const { print, channel } = selection;
    const resource = graphResource(print, channel);
    const next = JSON.stringify(resource.key);
    if (this.graphKey !== next) {
      this.stopGraph();
      this.graphKey = next;
      this.graph.use(runtime, forViewer(runtime.session, resource));
    }
    const read = this.graph.value;
    if (read?.status === "failed") {
      this.clock(undefined);
      const status = failure(read.error);
      return status === "denied" || status === "changed" ? { status } : { status, ...selection };
    }
    if (read?.status !== "ready") return { status: "loading", ...selection };
    const graph = read.data;
    this.clock(graph);
    const age = graph.age_seconds === null ? null : graph.age_seconds + (performance.now() - this.received) / 1000;
    return { status: "ready", ...selection, graph, age };
  }
}
