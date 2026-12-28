import { expect, test } from "bun:test";
import { fireEvent, within } from "@testing-library/dom";
import { end, graph, live, start } from "./print-fixture";

function readings(data: unknown) {
  return live((url) => (url.pathname.endsWith("/graph") ? Response.json(data) : undefined));
}

test.each(["unknown", "expired", "not_captured", "outage"])(
  "a completely missing interval has no invented statistics: %s",
  async (reason) => {
    const view = readings({
      ...graph(),
      points: [],
      stats: null,
      age_seconds: null,
      latest: null,
      gaps: [{ from: start, to: end, reason }],
    });
    await view.waitForState("ready");
    expect(view.screen.getByRole("listitem").getAttribute("data-gap")).toBe(reason);
    expect(view.screen.queryByRole("definition")).toBeNull();
    fireEvent.click(view.screen.getByRole("button", { name: "Table" }));
    const table = await view.screen.findByRole("table");
    expect(within(table).getAllByRole("rowheader")).toHaveLength(1);
  },
);

test("the equivalent table includes a gap between measurements and summaries, but the average is the owner's", async () => {
  const base = graph();
  const data = {
    ...base,
    resolution_seconds: 600,
    gaps: [{ from: "2026-12-08T10:25:00Z", to: "2026-12-08T10:44:00Z", reason: "not_captured" }],
    points: [
      {
        from: "2026-12-08T10:10:00Z",
        to: "2026-12-08T10:19:30.000000001Z",
        stats: { min: 30, max: 70, mean: 50, count: 10 },
        resolution_seconds: 600,
        last_target: 65,
      },
      { at: "2026-12-08T10:20:00Z", value: 55, target: 65, quality: "estimated" },
      { ...base.latest, break_before: true },
    ],
    stats: { min: 30, max: 70, mean: 51, count: 11 },
  };
  const view = readings(data);
  await view.waitForState("ready");
  expect(view.stats()).toEqual(["61 °C", "65 °C", "30 °C", "70 °C", "51 °C"]);
  expect(view.screen.getByRole("status").parentElement?.getAttribute("data-resolution")).toBe("reduced");
  const button = view.screen.getByRole<HTMLButtonElement>("button", { name: "Table" });
  button.focus();
  fireEvent.click(button);
  await view.panel.updateComplete;
  expect(view.doc.activeElement).toBe(view.screen.getByRole("button", { name: "Chart" }));
  const table = within(view.screen.getByRole("table", { name: "Bed history" }));
  expect(table.getAllByRole("rowheader")).toHaveLength(4);
  expect(table.getAllByRole("columnheader").map((node) => node.textContent)).toEqual(["Time", "Reading", "Target"]);
});

test("an outage marker is not the last measured value or a target", async () => {
  const base = graph();
  const latest = { at: "2026-12-08T10:46:05Z", quality: "unavailable" };
  const view = readings({
    ...base,
    latest,
    age_seconds: 3,
    points: [base.latest, latest],
    gaps: [{ from: latest.at, to: end, reason: "outage" }],
  });
  await view.waitForState("ready");
  expect(view.screen.getAllByRole("term").map((node) => node.textContent)).toEqual(["Latest", "Min", "Max", "Avg"]);
  expect(view.stats()).toEqual(["Unavailable", "61 °C", "61 °C", "61 °C"]);
});

test("no readings is distinct from capture being off", async () => {
  const view = readings({ ...graph(), latest: null, age_seconds: null, points: [], stats: null });
  await view.waitForState("ready");
  expect(view.screen.getByRole("status")).not.toBeNull();
  expect(view.screen.queryByRole("listitem")).toBeNull();
  expect(view.screen.queryByRole("img")).toBeNull();
  expect(view.screen.queryByRole("table")).toBeNull();
});

test("estimated evidence never supplies measured statistics", async () => {
  const latest = { ...graph().latest, quality: "estimated" };
  const view = readings({ ...graph(), latest, points: [latest], stats: null });
  await view.waitForState("ready");
  expect(view.screen.getAllByRole("term").map((node) => node.textContent)).toEqual(["Estimate", "Target"]);
  expect(view.stats()).toEqual(["61 °C", "65 °C"]);
});
