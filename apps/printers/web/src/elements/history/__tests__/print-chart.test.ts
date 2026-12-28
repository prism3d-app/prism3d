import { afterEach, expect, test } from "bun:test";
import { within } from "@testing-library/dom";
import { render } from "lit";
import { printHover, printSeries, timeline } from "../chart-data";
import { printChart } from "../print-chart";
import type { Gap, PrintGraph, PrintPoint } from "../print-data";

const at = (second: number) => `2026-04-12T10:00:${String(second).padStart(2, "0")}Z`;
const mounted = new Set<HTMLElement>();
afterEach(() => {
  for (const root of mounted) root.remove();
  mounted.clear();
});
const sample = (second: number, value: number, target: number | null = 225): PrintPoint => ({
  at: at(second),
  quality: "measured",
  value,
  target,
});

function graph(points: readonly PrintPoint[], gaps: readonly Gap[] = []): PrintGraph {
  return {
    printer_id: "00000000-0000-4000-8000-000000000001",
    job_id: "00000000-0000-4000-8000-000000000002",
    channel: "00000000-0000-4000-8000-000000000003",
    capability: "temperature",
    unit: "celsius",
    from: at(0),
    to: at(20),
    as_of: at(25),
    latest: null,
    age_seconds: null,
    resolution_seconds: null,
    stats: null,
    points,
    gaps,
  };
}

function show(graph: PrintGraph, table = false, pointer?: number) {
  const root = document.createElement("div");
  mounted.add(root);
  document.body.append(root);
  const view = { graph, table, pointer, width: 300, name: "Nozzle", pointAt() {}, clearPointer() {} };
  render(printChart(view), root);
  return {
    screen: within(root),
    rows: within(root).getAllByRole("row").slice(1),
    move(offset: number) {
      render(printChart({ ...view, pointer: offset }), root);
    },
  };
}

function times(row: Element) {
  return Array.from(row.querySelectorAll("time"), (time) => time.getAttribute("datetime"));
}

function readings(row: Element) {
  return Array.from(row.querySelectorAll("data"), (value) => value.textContent);
}

test("the chart and table-only view expose the same exact temperatures, targets and tied timestamps", () => {
  const instant = "2026-04-12T11:00:06.123456789+01:00";
  const data = graph([
    { at: instant, quality: "measured", value: 212.375, target: 225 },
    { at: instant, quality: "estimated", value: 212.5, target: null },
    { at: "2026-04-12T10:00:06.123456790Z", quality: "unavailable" },
  ]);
  for (const table of [false, true]) {
    const { rows, screen } = show(data, table);
    expect(screen.queryAllByRole("img")).toHaveLength(table ? 0 : 1);
    const equivalent = within(screen.getByRole("table", { name: "Nozzle history" }));
    expect(equivalent.getAllByRole("columnheader")).toHaveLength(3);
    expect(equivalent.getAllByRole("rowheader")).toHaveLength(3);
    expect(rows.map(times)).toEqual([[instant], [instant], ["2026-04-12T10:00:06.123456790Z"]]);
    expect(rows.map((row) => row.getAttribute("data-quality"))).toEqual(["measured", "estimated", "unavailable"]);
    expect(rows.map(readings)).toEqual([["212.375 °C", "225 °C"], ["212.5 °C"], []]);
    const local = new Date(instant).toTimeString().slice(0, 8);
    expect(rows[0]?.querySelector("time")?.textContent).toBe(`${local}.123456789`);
  }
});

test("a missing interval breaks the reading and target even without a separate break flag", () => {
  const data = graph(
    [sample(1, 222), sample(4, 224), sample(12, 221), sample(19, 220)],
    [{ from: at(5), to: at(12), reason: "not_captured" }],
  );
  const { screen, rows, move } = show(data, false, 0.4);
  const chart = screen.getByRole("img");
  expect(chart.getElementsByTagName("path")).toHaveLength(4);
  expect(chart.getElementsByTagName("circle")).toHaveLength(4);
  const series = printSeries(timeline(data));
  expect(series.bands).toEqual([[5, 12]]);
  expect(rows.map(times)).toEqual([[at(1)], [at(4)], [at(5), at(12)], [at(12)], [at(19)]]);
  expect(rows[2]?.getAttribute("data-gap")).toBe("not_captured");
  expect(printHover(series, 0.4)).toBeUndefined();
  move(0.6);
  expect(chart.getElementsByTagName("circle")).toHaveLength(5);
  move(0.25);
  expect(chart.getElementsByTagName("circle")).toHaveLength(4);
});

test("breaks and unavailable samples are interruptions, not invented outages or target continuations", () => {
  const data = graph([
    sample(0, 200),
    { ...sample(4, 220), break_before: true },
    { at: at(6), quality: "unavailable" },
    sample(10, 221),
    sample(14, 224, null),
    sample(18, 223),
  ]);
  const { screen, rows } = show(data, false, 0.1);
  expect(rows.map(times)).toEqual([[at(0)], [at(4)], [at(4)], [at(6)], [at(10)], [at(14)], [at(18)]]);
  expect(rows[1]?.hasAttribute("data-break-before")).toBe(true);
  expect(screen.getByRole("img").getElementsByTagName("path")).toHaveLength(1);
  const series = printSeries(timeline(data));
  expect(series.readings.map((group) => group.map((row) => row.target))).toEqual([[225], [225], [225, null, 225]]);
  expect(series.bands).toEqual([]);
  expect(printHover(series, 0.35)).toBeUndefined();
  expect(printHover(series, 0.65)?.value).toBe(224);
  expect(printHover(series, 0.99)).toBeUndefined();
});

test("interval means retain support, statistics, resolution and last target without extending either trace", () => {
  const data = graph([
    sample(0, 220),
    {
      from: at(1),
      to: at(11),
      stats: { count: 12, min: 218, max: 226, mean: 222.125 },
      resolution_seconds: 10,
      last_target: 224,
      break_before: true,
    },
    sample(12, 222),
  ]);
  const { screen, rows } = show(data, false, 0.3);
  expect(rows.map(times)).toEqual([[at(0)], [at(1)], [at(1), at(11)], [at(12)]]);
  expect(rows[2]?.getAttribute("data-quality")).toBe("mean");
  expect(rows.map(readings)[2]).toEqual(["222.125 °C", "12", "218 °C", "226 °C", "224 °C"]);
  expect(screen.getByRole("img").getElementsByTagName("path")).toHaveLength(0);
  expect(printHover(printSeries(timeline(data)), 0.3)?.value).toBe(222.125);
  expect(printHover(printSeries(timeline(data)), 0.55)).toBeUndefined();
});

test("the fan preserves fractional percent and zero; its outage and trailing unknown coverage have no values", () => {
  const data: PrintGraph = {
    ...graph(
      [sample(0, 0, null), sample(5, 31.25, null)],
      [
        { from: at(6), to: at(8), reason: "outage" },
        { from: at(8), to: at(20), reason: "unknown" },
      ],
    ),
    capability: "fan_speed",
    unit: "percent",
  };
  const { rows, screen } = show(data, false, 0);
  expect(screen.getAllByRole("columnheader")).toHaveLength(2);
  expect(rows.map(readings)).toEqual([["0%"], ["31.25%"], [], []]);
  const series = printSeries(timeline(data));
  expect(series.bands).toEqual([
    [6, 8],
    [8, 20],
  ]);
  expect(printHover(series, 0)?.value).toBe(0);
});

test("sub-millisecond support keeps a gap between adjacent samples instead of collapsing their timestamps", () => {
  const data: PrintGraph = {
    ...graph(
      [
        { at: "2026-04-12T10:00:00.000000001Z", quality: "measured", value: 220, target: null },
        { at: "2026-04-12T10:00:00.000000004Z", quality: "measured", value: 222, target: null },
      ],
      [{ from: "2026-04-12T10:00:00.000000002Z", to: "2026-04-12T10:00:00.000000004Z", reason: "expired" }],
    ),
    to: "2026-04-12T10:00:00.000000008Z",
  };
  const { screen, rows } = show(data);
  expect(rows[1]?.getAttribute("data-gap")).toBe("expired");
  expect(screen.getByRole("img").getElementsByTagName("path")).toHaveLength(0);
  expect(printSeries(timeline(data)).bands).toEqual([[2e-9, 4e-9]]);
});
