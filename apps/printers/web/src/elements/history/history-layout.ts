import type { LitElement } from "lit";
import { createRef } from "lit/directives/ref.js";
import { pointerOffset } from "./chart";

let instances = 0;

/** Only the readings column, not the surrounding two-column page, sets
 * the chart width. Focus transitions are one-shot, not sample updates. */
export class HistoryLayout {
  readonly id = `printers-recorded-${++instances}`;
  readonly column = createRef<HTMLElement>();
  private observed: HTMLElement | undefined;
  private size: ResizeObserver | undefined;
  private width = 300;
  pointer: number | undefined;
  focus: string | undefined = "title";
  table = false;
  page = 0;

  constructor(private readonly host: LitElement) {}

  clear() {
    this.focus = "title";
    this.size?.disconnect();
    this.observed = undefined;
  }

  rememberFocus() {
    const active = this.host.ownerDocument.activeElement;
    if (active && this.host.contains(active)) this.focus = active.getAttribute("data-focus") ?? "title";
  }

  resetPlot() {
    this.table = false;
    this.page = 0;
    this.pointer = undefined;
  }

  toggle = () => {
    this.table = !this.table;
    this.pointer = undefined;
    this.host.requestUpdate();
  };

  move = (page: number) => {
    this.page = page;
    this.pointer = undefined;
    this.host.requestUpdate();
  };

  plot(name: string) {
    return { name, width: this.width, pointer: this.pointer, pointAt: this.pointAt, clearPointer: this.clearPointer };
  }

  private pointAt = (event: PointerEvent) => {
    this.pointer = pointerOffset(event);
    this.host.requestUpdate();
  };

  private clearPointer = () => {
    this.pointer = undefined;
    this.host.requestUpdate();
  };

  private measure = () => {
    const width = this.observed?.clientWidth;
    if (!width || width === this.width) return;
    this.width = width;
    this.host.requestUpdate();
  };

  observe(column: HTMLElement | undefined) {
    if (this.observed !== column) {
      this.size?.disconnect();
      this.observed = column;
      this.measure();
      if (this.observed && typeof ResizeObserver !== "undefined") {
        this.size = new ResizeObserver(this.measure);
        this.size.observe(this.observed);
      }
    }
  }

  updated(status: string) {
    this.observe(this.column.value);
    if (status === "loading" || !this.focus) return;
    const target =
      this.host.querySelector<HTMLElement>(`[data-focus="${this.focus}"]`) ??
      this.host.querySelector<HTMLElement>("[data-focus=title]");
    target?.focus();
    this.focus = undefined;
  }
}
