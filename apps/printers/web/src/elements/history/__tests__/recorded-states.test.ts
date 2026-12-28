import { expect, test } from "bun:test";
import { fireEvent, within } from "@testing-library/dom";
import { fixture, settle, status } from "./fixture";
import { bed, end, firstJob, graph, start } from "./print-fixture";
import { archive, first, recorded, run } from "./recorded-fixture";

test.each(["not_saved", "pending", "expired", "unavailable", "over_budget"])(
  "archive state %s is never a source of readings and never changes the print outcome",
  async (state) => {
    let recovering = false;
    const view = recorded((url) => {
      if (recovering || !url.pathname.endsWith("/archive")) return undefined;
      return Response.json({ ...archive(), observations: undefined, session_gaps: undefined, state });
    });
    await view.choose(first);
    await view.waitForState("retained");
    await view.choose("View archive");
    await view.waitForState(state);
    expect(view.detail().getAttribute("data-outcome")).toBe("failed");
    expect(view.detail().getAttribute("data-source")).toBe("archive");
    expect(view.screen.queryByRole("definition")).toBeNull();
    expect(view.screen.queryByRole("table")).toBeNull();
    expect(view.screen.queryByRole("img")).toBeNull();
    if (["unavailable", "pending", "over_budget"].includes(state)) {
      recovering = true;
      await view.choose("Try again");
      await view.waitForState("verified");
      expect(view.screen.getByRole("cell", { name: "61 °C" })).not.toBeNull();
    }
  },
);

test.each(["capacity", "interrupted", "sampled"])(
  "session limit %s is distinct from a sensor outage and cannot establish a full-print average",
  async (reason) => {
    const view = recorded((url) =>
      url.pathname.endsWith("/archive")
        ? Response.json({
            ...archive(),
            state: "verified_partial",
            session_gaps: [{ from: start, to: end, reason }],
            observations: [{ at: start, quality: "unavailable" }, graph().latest],
          })
        : undefined,
    );
    await view.choose(first);
    await view.choose("View archive");
    await view.waitForState("verified_partial");
    expect(view.screen.getByRole("complementary").querySelector("[data-limit]")?.getAttribute("data-limit")).toBe(
      reason,
    );
    expect(view.screen.queryByText("Avg")).toBeNull();
    await view.choose("Table");
    const table = within(view.screen.getByRole("table"));
    expect(table.getByRole("cell", { name: "Unavailable" })).not.toBeNull();
  },
);

test("a verified empty archive does not invent a last measurement", async () => {
  const view = recorded((url) =>
    url.pathname.endsWith("/archive") ? Response.json({ ...archive(), observations: [] }) : undefined,
  );
  await view.choose(first);
  await view.choose("View archive");
  await view.waitForState("verified");
  expect(view.screen.queryByRole("table")).toBeNull();
  expect(view.screen.queryByRole("img")).toBeNull();
  expect(view.screen.queryByRole("definition")).toBeNull();
});

test("a qualified active print has no archive route until the very same run closes", async () => {
  let closed = false;
  const active = { ...run(), ended_at: null, outcome: null };
  const view = recorded((url) => {
    if (url.pathname.endsWith("/prints")) return Response.json({ prints: [active], next: null });
    if (!closed && url.pathname.endsWith(firstJob)) return Response.json({ ...active, channels: [bed] });
    if (!closed && url.pathname.endsWith("/graph")) return Response.json(graph());
    return undefined;
  });
  await view.choose(first);
  await view.waitForState("retained");
  expect(view.detail().getAttribute("data-outcome")).toBe("active");
  expect(view.screen.queryByRole("button", { name: "View archive" })).toBeNull();
  closed = true;
  view.stream().notice(["1"]);
  await view.choose("View archive");
  await view.waitForState("verified");
  expect(view.detail().getAttribute("data-outcome")).toBe("failed");
});

test("a print with no eligible channels offers neither charts nor an archive", async () => {
  const view = recorded((url) =>
    url.pathname.endsWith(firstJob) ? Response.json({ ...run(), channels: [] }) : undefined,
  );
  await view.choose(first);
  await view.waitForState("no-channels");
  expect(view.screen.queryByRole("img")).toBeNull();
  expect(view.screen.queryByRole("button", { name: "View archive" })).toBeNull();
});

test.each(["prints", firstJob, "graph", "archive"])("a failed %s read can be retried", async (endpoint) => {
  let fail = true;
  const view = recorded((url) => (fail && url.pathname.endsWith(`/${endpoint}`) ? status(503) : undefined));
  if (endpoint !== "prints") await view.choose(first);
  if (endpoint === "archive") await view.choose("View archive");
  await view.waitForState("failed");
  expect(view.screen.getByRole("alert")).not.toBeNull();
  expect(view.screen.queryByRole("img")).toBeNull();
  fail = false;
  await view.choose("Try again");
  await view.waitForState(endpoint === "prints" ? "list" : endpoint === "archive" ? "verified" : "retained");
});

test("the archive remains selectable when graph evidence exceeds its separate budget", async () => {
  const view = recorded((url) => (url.pathname.endsWith("/graph") ? status(422) : undefined));
  await view.choose(first);
  await view.waitForState("budget");
  await view.choose("View archive");
  await view.waitForState("verified");
  expect(view.screen.getByRole("img")).not.toBeNull();
});

test("the retained chart has a keyboard table and a pointer can leave it", async () => {
  const view = recorded();
  await view.choose(first);
  await view.waitForState("retained");
  const chart = view.screen.getByRole("img");
  fireEvent.pointerMove(chart, { clientX: 42 });
  await view.panel.updateComplete;
  fireEvent.pointerLeave(chart);
  await view.choose("Table");
  expect(view.screen.queryByRole("img")).toBeNull();
  expect(view.screen.getByRole("table", { name: "Bed history" })).not.toBeNull();
  await view.choose("Chart");
  expect(view.screen.getByRole("img")).not.toBeNull();
});

test("large archives expose bounded pages of exact readings, including the last one", async () => {
  const observations = Array.from({ length: 501 }, (_, index) => ({
    ...graph().latest,
    at: new Date(Date.parse(start) + index * 1000).toISOString(),
    value: index === 500 ? 72 : 59,
  }));
  const view = recorded((url) =>
    url.pathname.endsWith("/archive") ? Response.json({ ...archive(), observations }) : undefined,
  );
  await view.choose(first);
  await view.choose("View archive");
  await view.waitForState("verified");
  await view.choose("Table");
  expect(within(view.screen.getByRole("table")).queryByText("72 °C")).toBeNull();
  await view.choose("Next readings");
  expect(view.screen.getByRole("cell", { name: "72 °C" })).not.toBeNull();
  await view.choose("Previous readings");
  expect(within(view.screen.getByRole("table")).queryByText("72 °C")).toBeNull();
});

test("the recorded view can disconnect before a result and distinguishes missing Printers", async () => {
  const view = fixture(undefined, { installed: [] }).mount({ recorded: true });
  await view.waitForState("not-installed");
  expect(view.screen.getByRole("alert")).not.toBeNull();
  const pending = Promise.withResolvers<Response>();
  const other = recorded(() => pending.promise);
  await other.waitForState("loading");
  other.panel.remove();
  pending.resolve(Response.json({ prints: [run()], next: null }));
  await settle();
  expect(other.screen.queryByRole("button", { name: first })).toBeNull();
});
