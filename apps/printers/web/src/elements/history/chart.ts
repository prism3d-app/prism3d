import { html, nothing, svg } from "lit";
import { styleMap } from "lit/directives/style-map.js";
import {
  DAY,
  gaps,
  hasReading,
  nearestReading,
  runs,
  type Series,
  sampleValue,
  stamp,
  tick,
  ticks,
  trace,
} from "./chart-data";
import type { History, HistoryUnit } from "./history-data";

const HEIGHT = 128;
const LEFT = 38;
const TOP = 8;
const BOTTOM = 110;

export interface ChartControls {
  readonly width: number;
  readonly name: string;
  readonly pointer: number | undefined;
  readonly pointAt: (event: PointerEvent) => void;
  readonly clearPointer: () => void;
}

interface ChartView extends ChartControls {
  readonly history: History;
  readonly unit: HistoryUnit;
  readonly hasTargets: boolean;
}

export function pointerOffset(event: PointerEvent) {
  const source = event.currentTarget;
  if (!source || !("getBoundingClientRect" in source) || typeof source.getBoundingClientRect !== "function") {
    return undefined;
  }
  const box: DOMRect = source.getBoundingClientRect();
  return (event.clientX - box.left - LEFT) / Math.max(1, box.width - LEFT);
}

/** Pixel coordinates keep the text the same size on a phone's wider sheet. */
function plot({ readings, means, from, to, unit }: Series, width: number) {
  const values = readings.flat().flatMap(({ value, target }) => (target === null ? [value] : [value, target]));
  for (const mean of means) values.push(mean.value);
  const axis = ticks(values, unit === "%");
  const low = axis[0] ?? 0;
  const high = axis.at(-1) ?? 100;
  const span = to > from ? to - from : 1;
  return {
    axis,
    span,
    center: (LEFT + width) / 2,
    x: (at: number) => LEFT + ((at - from) / span) * (width - LEFT),
    y: (value: number) => BOTTOM - ((value - low) / Math.max(1, high - low)) * (BOTTOM - TOP),
  };
}

type Plot = ReturnType<typeof plot>;

/** Color bands over each gap; label the widest on whichever side has room. */
function noReadings(series: Series, { x, center }: Plot) {
  const bands = series.bands.map(([from, to]): [number, number] => [x(from), x(to)]);
  if (series.kind === "print") {
    return bands.map(
      ([from, to]) => svg`<rect class="printers-history-gap"
      x=${from} y=${TOP} width=${to - from} height=${BOTTOM - TOP}></rect>`,
    );
  }
  const widest = bands.reduce<[number, number] | undefined>(
    (best, band) => (!best || band[1] - band[0] > best[1] - best[0] ? band : best),
    undefined,
  );
  const middle = widest ? (widest[0] + widest[1]) / 2 : undefined;
  return svg`
    ${bands.map(
      ([from, to]) => svg`<rect class="printers-history-gap"
      x=${Math.min(from, (from + to) / 2 - 2)} y="0" width=${Math.max(4, to - from)} height=${BOTTOM}></rect>`,
    )}
    ${
      middle === undefined
        ? nothing
        : svg`<text class="printers-history-tick printers-history-gap-label"
          x=${middle > center ? middle - 6 : middle + 6} y=${TOP + 6}
          text-anchor=${middle > center ? "end" : "start"}>No readings</text>`
    }
  `;
}

function axes({ kind, from, origin, unit }: Series, width: number, { x, y, axis, span }: Plot) {
  const divisions = kind === "device" || span > DAY ? 2 : 3;
  return svg`
    ${axis.map(
      (value) => svg`
      <line class="printers-history-grid" x1=${LEFT} x2=${width} y1=${y(value)} y2=${y(value)}></line>
      <text class="printers-history-tick" x=${LEFT - 6} y=${y(value)} dy="0.35em" text-anchor="end">${value}${unit}</text>
    `,
    )}
    ${Array.from({ length: divisions + 1 }, (_, index) => {
      const at = from + (index * span) / divisions;
      const label = index === divisions && kind === "device" ? "now" : tick(origin + at, span);
      return svg`<text class="printers-history-tick" x=${x(at)} y=${HEIGHT - 2}
        text-anchor=${index === 0 ? "start" : index === divisions ? "end" : "middle"}>${label}</text>`;
    })}
  `;
}

function traces({ kind, readings, means, unit }: Series, { x, y }: Plot) {
  const targets = readings.flatMap((run) => runs(run.map(({ at, target }) => ({ at, value: target, target: null }))));
  const dots = readings.filter((run) => kind === "print" || run.length === 1).flat();
  return svg`
    ${targets.map((run) => {
      const [first] = run;
      return kind === "print" && run.length === 1 && first
        ? svg`<circle class="printers-history-target-dot" cx=${x(first.at)} cy=${y(first.value)} r="2"></circle>`
        : svg`<path class="printers-history-target" data-series=${kind} d=${trace(run, x, y, true)}></path>`;
    })}
    ${readings
      .filter((run) => run.length > 1)
      .map(
        (run) =>
          svg`<path class="printers-history-reading" data-series=${kind} d=${trace(run, x, y, unit === "%")}></path>`,
      )}
    ${dots.map(
      ({ at, value }) =>
        svg`<circle class="printers-history-lone" data-series=${kind} cx=${x(at)} cy=${y(value)} r="2"></circle>`,
    )}
    ${means.map(
      ({ from, to, value }) => svg`<line class="printers-history-mean"
      x1=${x(from)} x2=${x(to)} y1=${y(value)} y2=${y(value)}></line>`,
    )}
  `;
}

function hoverAt(view: ChartView, span: number) {
  if (view.pointer === undefined) return undefined;
  const point = nearestReading(view.history.points.filter(hasReading), view.history.from + span * view.pointer);
  if (!point) return undefined;
  return {
    at: point.at,
    value: point.value,
    time: stamp(point.at, span),
    reading:
      sampleValue(point.value, view.unit) +
      (point.target === null ? "" : ` · target ${sampleValue(point.target, view.unit)}`),
  };
}

function tooltip(hover: NonNullable<Series["hover"]>, { x, y, center }: Plot, kind: Series["kind"]) {
  const flip = x(hover.at) > center;
  const position = {
    [flip ? "right" : "left"]: flip ? `calc(100% - ${x(hover.at)}px)` : `${x(hover.at)}px`,
    top: `${y(hover.value)}px`,
    "--history-tip-x": flip ? "-0.625rem" : "0.625rem",
    "--history-tip-y": y(hover.value) > BOTTOM / 2 ? "calc(-100% - 0.6875rem)" : "0.6875rem",
  };
  return html`<div class="printers-history-tip" data-series=${kind} style=${styleMap(position)} aria-hidden="true">
    <small class="printers-history-tip-time">${hover.time}</small>
    <strong class="printers-history-tip-value">${hover.reading}</strong>
  </div>`;
}

function sampleTable({ history, name, unit, hasTargets }: ChartView, span: number) {
  // The wrapper hides the caption too, which is laid out outside the table's own box.
  return html`<div class="printers-history-visually-hidden">
    <table>
      <caption>${name} history</caption>
      <thead>
        <tr>
          <th scope="col">Time</th>
          <th scope="col">${name}</th>
          ${hasTargets ? html`<th scope="col">Target</th>` : nothing}
        </tr>
      </thead>
      <tbody>
        ${history.points.filter(hasReading).map(
          ({ at, value, target }) => html`
          <tr>
            <th scope="row">${stamp(at, span)}</th>
            <td>${sampleValue(value, unit)}</td>
            ${hasTargets ? html`<td>${target === null ? "None" : sampleValue(target, unit)}</td>` : nothing}
          </tr>
        `,
        )}
      </tbody>
    </table>
  </div>`;
}

export function historyChart(view: ChartView) {
  const { from, to, points } = view.history;
  const span = Math.max(1, to - from);
  return html`${chartPlot(view, {
    kind: "device",
    from,
    to,
    origin: 0,
    unit: view.unit,
    readings: runs(points),
    bands: gaps(points, to),
    means: [],
    hover: hoverAt(view, span),
  })}${sampleTable(view, span)}`;
}

export function chartPlot(view: ChartControls, series: Series) {
  const width = series.kind === "print" ? view.width - 6 : view.width;
  const geometry = plot(series, width);
  const { x, y } = geometry;
  const { hover } = series;
  return html`
    <svg class="printers-history-svg" data-series=${series.kind} role="img" aria-label=${`${view.name} history chart`}
      width=${width} height=${HEIGHT}
      @pointermove=${view.pointAt} @pointerdown=${view.pointAt} @pointerleave=${view.clearPointer}>
      ${axes(series, width, geometry)}
      ${noReadings(series, geometry)}
      ${traces(series, geometry)}
      ${
        hover
          ? svg`<line class="printers-history-crosshair" x1=${x(hover.at)} x2=${x(hover.at)} y1="0" y2=${BOTTOM}></line>
            <circle class="printers-history-highlight" cx=${x(hover.at)} cy=${y(hover.value)} r="5"></circle>`
          : nothing
      }
      <rect class="printers-history-hit" x=${LEFT} y="0" width=${Math.max(0, width - LEFT)} height=${BOTTOM}></rect>
    </svg>
    ${hover ? tooltip(hover, geometry, series.kind) : nothing}
  `;
}
