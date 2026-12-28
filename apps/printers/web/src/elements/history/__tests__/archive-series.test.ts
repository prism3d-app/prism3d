import { expect, test } from "bun:test";
import { within } from "@testing-library/dom";
import { render } from "lit";
import { archivePage } from "../archive-series";
import { archivePages, archiveView } from "../archive-view";
import { printSeries, timeline } from "../chart-data";
import type { PrintGraph, Sample } from "../print-data";
import { printSummary } from "../print-summary";
import type { Archive, SessionGap } from "../recorded-data";

const at = (second: number) => `2026-04-12T10:00:${String(second).padStart(2, "0")}Z`;
const controls = { width: 300, name: "Bed", pointer: undefined, pointAt() {}, clearPointer() {} };
const selection = {
  printer_id: "1",
  job_id: "10000000-0000-4000-8000-000000000001",
  capability: "temperature",
  channel: "20000000-0000-4000-8000-000000000001",
  unit: "celsius",
  from: at(0),
  to: at(20),
} as const;

function measured(second: number, value: number): Sample {
  return { at: at(second), quality: "measured", target: 60, value };
}

function archive(observations: readonly Sample[], session_gaps: readonly SessionGap[] = []) {
  return {
    ...selection,
    state: session_gaps.length ? "verified_partial" : "verified",
    observations,
    session_gaps,
  } satisfies Archive;
}

function mount(data: Archive, table = false, page = 0) {
  const root = document.createElement("div");
  render(archiveView(data, controls, table, page), root);
  return within(root);
}

function times(row: Element) {
  return Array.from(row.getElementsByTagName("time"), (time) => time.dateTime);
}

function values(row: Element) {
  return Array.from(row.getElementsByTagName("data"), (value) => value.value);
}

test("late samples sort by exact instant and ties keep delivery order in the chart equivalent and table", () => {
  const earlier = "2026-04-12T10:00:01.123456789Z";
  const later = "2026-04-12T10:00:01.123456790Z";
  const tied = "2026-04-12T11:00:01.123456790+01:00";
  const observations: Sample[] = [
    { at: later, quality: "measured", value: 61.25, target: 65 },
    { at: tied, quality: "estimated", value: 66, target: null },
    { at: earlier, quality: "measured", value: 60.75, target: 65 },
  ];
  const data = { ...archive(observations), from: "2025-01-01T00:00:00Z" };
  for (const table of [false, true]) {
    const screen = mount(data, table);
    expect(screen.queryAllByRole("img", { name: "Bed history chart" })).toHaveLength(table ? 0 : 1);
    expect(screen.queryAllByRole("region", { name: "Bed samples" })).toHaveLength(table ? 1 : 0);
    const rows = within(screen.getByRole("table", { name: "Bed history" }))
      .getAllByRole("row")
      .slice(1);
    expect(rows.map(times)).toEqual([[earlier], [later], [tied]]);
    expect(rows.map(values)).toEqual([["60.75", "65"], ["61.25", "65"], ["66"]]);
    expect(rows.map((row) => row.dataset["quality"])).toEqual(["measured", "measured", "estimated"]);
    expect(screen.getAllByRole("definition").map((node) => node.textContent)).toEqual([
      "66 °C",
      "60.8 °C",
      "61.3 °C",
      "61 °C",
    ]);
    expect(screen.getAllByRole("time").at(-1)?.getAttribute("datetime")).toBe(tied);
  }
  expect(observations.map((point) => point.at)).toEqual([later, tied, earlier]);
});

test("a session switch-off shades only its known span, separately from an unavailable sensor sample", () => {
  const data = archive(
    [measured(2, 60), { at: at(4), quality: "unavailable" }, measured(6, 59), measured(15, 61)],
    [{ from: at(8), to: at(14), reason: "disabled" }],
  );
  const graph = archivePage(data, 0);
  if (!graph) throw new Error("Missing verified page");
  expect(graph.stats).toEqual({ min: 59, max: 61, mean: 60, count: 3 });
  const series = printSeries(timeline(graph));
  expect(series.bands).toEqual([[8, 14]]);
  expect(series.readings.map((run) => run.map((point) => point.at))).toEqual([[2], [6], [15]]);
  const screen = mount(data);
  expect(screen.getByRole("img").getElementsByTagName("path")).toHaveLength(0);
  const notes = screen.getAllByRole("listitem");
  expect(notes.map(times)).toEqual([[at(8), at(14)], [at(4)]]);
  expect(notes[0]?.dataset["gap"]).toBe("disabled");
  expect(notes[1]?.dataset["quality"]).toBe("unavailable");
  expect(screen.getAllByRole("rowheader").map(times)).toEqual([[at(2)], [at(4)], [at(6)], [at(8), at(14)], [at(15)]]);
});

const uncertain: SessionGap["reason"][] = ["capacity", "sampled", "interrupted"];
test.each(uncertain)(
  "%s coverage preserves isolated readings but supplies no cutoff or session statistics",
  (reason) => {
    const data = archive(
      [measured(2, 55), measured(4, 56), measured(7, 57), measured(12, 58), measured(15, 59)],
      [
        { from: at(3), to: at(15), reason },
        { from: at(5), to: at(6), reason },
      ],
    );
    const graph = archivePage(data, 0);
    if (!graph) throw new Error("Missing verified page");
    expect(graph.stats).toBeNull();
    const series = printSeries(timeline(graph));
    expect(series.bands).toEqual([]);
    expect(series.readings.map((run) => run.map((point) => point.at))).toEqual([[2], [4], [7], [12], [15]]);
    const screen = mount(data);
    expect(screen.getAllByRole("definition").map((node) => node.textContent)).toEqual(["59 °C", "60 °C"]);
    expect(screen.getAllByRole("listitem").map(times)).toEqual([
      [at(3), at(15)],
      [at(5), at(6)],
    ]);
    expect(screen.getByRole("img").getElementsByTagName("path")).toHaveLength(0);
    expect(
      screen
        .getAllByRole("row")
        .map((row) => row.dataset["gap"])
        .filter(Boolean),
    ).toEqual([reason, reason]);
  },
);

test("an estimated zero fan speed and a last outage are neither a target nor measured statistics", () => {
  const data: Archive = {
    ...archive([
      { at: at(3), quality: "estimated", value: 0, target: null },
      { at: at(4), quality: "unavailable" },
    ]),
    capability: "fan_speed",
    unit: "percent",
  };
  const screen = mount(data, true);
  expect(screen.getAllByRole("columnheader")).toHaveLength(2);
  expect(screen.getAllByRole("row").slice(1).map(values)).toEqual([["0"], []]);
  expect(screen.getAllByRole("definition")).toHaveLength(1);
  expect(screen.getByRole("listitem").dataset["quality"]).toBe("unavailable");
});

test("large archives bound chart and table together, including ties; summaries still cover all measurements", () => {
  const data = archive(Array.from({ length: 1001 }, (_, index) => measured(0, index)));
  expect(archivePages(data)).toBe(3);
  const page = archivePage(data, 1);
  expect(page?.stats).toEqual({ min: 0, max: 1000, count: 1001, mean: 500 });
  const screen = mount(data, false, 1);
  expect(screen.getByRole("img").getElementsByTagName("circle")).toHaveLength(500);
  const rows = screen.getAllByRole("row").slice(1);
  expect(rows).toHaveLength(500);
  expect(rows.slice(0, 1).map(values)).toEqual([["500", "60"]]);
  expect(rows.slice(-1).map(values)).toEqual([["999", "60"]]);
  expect(screen.getAllByRole("definition").map((node) => node.textContent)).toEqual([
    "1000 °C",
    "60 °C",
    "0 °C",
    "1000 °C",
    "500 °C",
  ]);
  expect(mount(data, true, 2).getAllByRole("row").slice(1).map(values)).toEqual([["1000", "60"]]);
  expect(mount(data, true, 3).queryByRole("table")).toBeNull();
});

test("capture off shades each affected page without repeating the original gap row", () => {
  const before = Array.from({ length: 499 }, () => measured(2, 55));
  const middle = Array.from({ length: 500 }, () => measured(8, 56));
  const data = archive(
    [...before, ...middle, measured(12, 57), measured(16, 58)],
    [{ from: at(4), to: at(15), reason: "disabled" }],
  );
  expect(archivePages(data)).toBe(3);
  for (const [index, from, to, band] of [
    [0, 0, 8, [4, 8]],
    [1, 8, 12, [0, 4]],
    [2, 12, 20, [0, 3]],
  ] as const) {
    const page = archivePage(data, index);
    if (!page) throw new Error("Missing verified page");
    expect([page.from, page.to, page.offset, page.total]).toEqual([at(from), at(to), index * 500, 1002]);
    expect(printSeries(timeline(page)).bands).toEqual([[...band]]);
    const screen = mount(data, false, index);
    const note = screen.getByRole("listitem");
    expect(note.dataset["gap"]).toBe("disabled");
    expect(times(note)).toEqual([at(4), at(15)]);
    expect(screen.getAllByRole("rowheader")).toHaveLength(index === 2 ? 2 : 500);
  }
});

test("uncertain coverage crossing a page boundary still explains both broken traces without shading", () => {
  const data = archive(
    [measured(12, 56), measured(13, 57), measured(16, 58)],
    [
      { from: at(4), to: at(15), reason: "capacity" },
      ...Array.from({ length: 498 }, (): SessionGap => ({ from: at(5), to: at(14), reason: "capacity" })),
      { from: at(6), to: at(12), reason: "disabled" },
    ],
  );
  expect(archivePages(data)).toBe(2);
  const page = archivePage(data, 1);
  if (!page) throw new Error("Missing verified page");
  expect(page.from).toBe(at(12));
  expect(page.stats).toBeNull();
  expect(printSeries(timeline(page)).bands).toEqual([]);
  const screen = mount(data, false, 1);
  expect(screen.queryAllByRole("listitem").map(times)).toEqual([[at(4), at(15)]]);
  expect(screen.getByRole("listitem").dataset["gap"]).toBe("capacity");
  expect(screen.getAllByRole("rowheader").map(times)).toEqual([[at(12)], [at(13)], [at(16)]]);
  expect(screen.getByRole("img").getElementsByTagName("path")).toHaveLength(0);
});

test("a verified gap-only slice has a table row but no last reading, unlike an empty or unpublished slice", () => {
  const gap = mount(archive([], [{ from: at(0), to: at(20), reason: "disabled" }]), true);
  expect(times(gap.getByRole("rowheader"))).toEqual([at(0), at(20)]);
  expect(gap.queryByRole("definition")).toBeNull();
  const empty = archive([]);
  expect(archivePages(empty)).toBe(0);
  expect(mount(empty).queryAllByRole("status")).toHaveLength(1);
  expect(mount(empty).queryByRole("time")).toBeNull();
  const pending: Archive = { ...selection, state: "pending" };
  expect(archivePages(pending)).toBe(0);
  expect(mount(pending).queryByRole("table")).toBeNull();
});

test("the retained graph shows its last sample instead of a live update or a guessed completion time", () => {
  const latest = measured(4, 55);
  const graph: PrintGraph = {
    ...selection,
    latest,
    as_of: at(25),
    age_seconds: 21,
    resolution_seconds: null,
    stats: { count: 1, min: 55, max: 55, mean: 55 },
    points: [latest],
    gaps: [],
  };
  const root = document.createElement("div");
  render(printSummary(graph, "Bed", undefined), root);
  expect(times(root)).toEqual([at(4)]);
  render(printSummary(graph, "Bed", null), root);
  expect(times(root)).toEqual([at(25)]);
});
