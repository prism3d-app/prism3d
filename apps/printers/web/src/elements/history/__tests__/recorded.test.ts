import { expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { end, firstJob, graph, live, nextJob, start } from "./print-fixture";
import { first, recorded, run, second } from "./recorded-fixture";

test("the same name on two runs never substitutes one job for the other", async () => {
  const view = recorded();
  await view.choose(second);
  await view.waitForState("retained");
  expect(view.detail().getAttribute("data-job")).toBe(nextJob);
  expect(view.detail().getAttribute("data-outcome")).toBe("interrupted");
  expect(view.screen.getByRole("img", { name: "Bed history chart" })).not.toBeNull();
  await view.choose("Print history");
  await view.waitForState("list");
  expect(view.doc.activeElement).toBe(view.button(second));
  await view.choose(first);
  await view.waitForState("retained");
  expect(view.detail().getAttribute("data-job")).toBe(firstJob);
  expect(view.detail().getAttribute("data-outcome")).toBe("failed");
  await view.choose("View archive");
  await view.waitForState("verified");
  expect(view.detail().getAttribute("data-outcome")).toBe("failed");
  await view.choose("Part fan");
  await view.waitForState("verified");
  expect(view.doc.activeElement).toBe(view.button("Part fan"));
  expect(view.screen.getByRole("img", { name: "Part fan history chart" })).not.toBeNull();
  await view.choose("Table");
  expect(view.doc.activeElement).toBe(view.button("Chart"));
  const table = within(view.screen.getByRole("table", { name: "Part fan history" }));
  expect(table.getByRole("cell", { name: "0%" })).not.toBeNull();
  expect(view.screen.queryByRole("img")).toBeNull();
  await view.choose("Back");
  await view.waitForState("retained");
  expect(view.button("Part fan").getAttribute("aria-pressed")).toBe("true");
  expect(view.doc.activeElement).toBe(view.button("View archive"));
});

test("a pruned graph leaves an explicit path to the archive without drawing an empty scale", async () => {
  const view = recorded((url) => {
    if (url.pathname.endsWith("/graph"))
      return Response.json({
        ...graph(),
        as_of: "2026-12-09T10:46:08Z",
        points: [],
        gaps: [{ from: start, to: end, reason: "expired" }],
        latest: null,
        stats: null,
        age_seconds: null,
      });
    return undefined;
  });
  await view.choose(first);
  await view.waitForState("retained");
  expect(view.screen.queryByRole("definition")).toBeNull();
  expect(view.screen.getByRole("listitem").getAttribute("data-gap")).toBe("expired");
  expect(view.screen.queryByRole("img")).toBeNull();
  await view.choose("View archive");
  await view.waitForState("verified");
  expect(view.screen.getByRole("cell", { name: "61 °C" })).not.toBeNull();
  expect(view.screen.queryByRole("listitem")).toBeNull();
});

test("page cursors survive a round trip even across an empty page", async () => {
  const view = recorded((url) => {
    if (!url.pathname.endsWith("/prints")) return undefined;
    const before = url.searchParams.get("before");
    if (before === "10") return Response.json({ prints: [run(nextJob)], next: null });
    return Response.json(before ? { prints: [], next: "10" } : { prints: [run()], next: "20" });
  });
  await view.choose("Older prints");
  await view.waitForState("empty");
  await view.choose("Older prints");
  await view.choose(second);
  await view.waitForState("retained");
  fireEvent.keyDown(view.button("Print history"), { key: "Escape" });
  await view.waitForState("list");
  expect(view.doc.activeElement).toBe(view.button(second));
  await view.choose("Newer prints");
  await view.waitForState("empty");
  await view.choose("Newer prints");
  await view.waitForState("list");
  expect(view.button(first)).not.toBeNull();
  let closed = false;
  view.panel.addEventListener("printers-history-close", () => {
    closed = true;
  });
  fireEvent.keyDown(view.button("Close"), { key: "Escape" });
  expect(closed).toBe(true);
});

test("the live view opens the same history publication without granting command access", async () => {
  const view = live();
  let opened = false;
  view.doc.addEventListener("printers-history-open", () => {
    opened = true;
  });
  fireEvent.click(await view.screen.findByRole("button", { name: "Print history" }));
  await waitFor(() => expect(opened).toBe(true), { container: view.panel });
});
