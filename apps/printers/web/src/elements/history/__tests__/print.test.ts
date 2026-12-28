import { expect, test } from "bun:test";
import { fireEvent, within } from "@testing-library/dom";
import { historyReply, settle, status } from "./fixture";
import { bed, fan, firstJob, graph, live, nextJob, selection } from "./print-fixture";

test("a print uses the eligible channel selected for the tile, not the device window", async () => {
  const view = live((url) => {
    if (url.pathname === "/api/printers/1/prints/current" && url.searchParams.get("series") === "bed")
      return Response.json(selection());
    if (url.pathname === `/api/printers/1/prints/${firstJob}/graph` && url.searchParams.get("channel") === bed.id)
      return Response.json(graph());
    return status(404);
  });
  await view.waitForState("ready");
  expect(view.screen.getByRole("button", { name: "Bed", pressed: true })).not.toBeNull();
  expect(view.screen.getByRole("button", { name: "This print", pressed: true })).not.toBeNull();
  expect(view.screen.getByRole("img", { name: "Bed history chart" })).not.toBeNull();
  expect(view.screen.getByRole("region", { name: "This print" }).getAttribute("data-job")).toBe(firstJob);
  expect(view.screen.getAllByRole("definition").map((node) => node.textContent?.trim())).toEqual([
    "61 °C",
    "65 °C",
    "61 °C",
    "61 °C",
    "61 °C",
  ]);
});

test("a channel change clears prior values, preserves focus and shows a real zero without a target", async () => {
  const pending = Promise.withResolvers<Response>();
  const view = live((url) => (url.searchParams.get("channel") === fan.id ? pending.promise : undefined));
  await view.waitForState("ready");
  const button = view.screen.getByRole<HTMLButtonElement>("button", { name: "Part fan" });
  button.focus();
  fireEvent.click(button);
  await view.waitForState("loading");
  expect(view.screen.queryByRole("img")).toBeNull();
  expect(view.screen.queryByRole("definition")).toBeNull();
  pending.resolve(Response.json(graph(fan)));
  await view.waitForState("ready");
  expect(view.doc.activeElement).toBe(button);
  expect(view.screen.getByRole("button", { name: "Part fan", pressed: true })).toBe(button);
  expect(view.stats()).toEqual(["0%", "0%", "0%", "0%"]);
  fireEvent.click(view.screen.getByRole("button", { name: "Table" }));
  const table = await view.screen.findByRole("table");
  expect(within(table).getAllByRole("rowheader")).toHaveLength(1);
  expect(view.screen.queryByRole("img")).toBeNull();
  fireEvent.click(view.screen.getByRole("button", { name: "Chart" }));
  expect(await view.screen.findByRole("img")).not.toBeNull();
});

test("device windows stay on the opening tile and never borrow another range's print data", async () => {
  const day = Promise.withResolvers<Response>();
  const view = live((url) =>
    url.searchParams.get("range") === "24h" && url.searchParams.get("series") === "bed" ? day.promise : undefined,
  );
  await view.waitForState("ready");
  fireEvent.click(view.screen.getByRole("button", { name: "Part fan" }));
  await view.waitForState("ready");
  const button = view.screen.getByRole<HTMLButtonElement>("button", { name: "24 h" });
  button.focus();
  fireEvent.click(button);
  await view.waitForState("loading");
  expect(view.screen.queryByRole("definition")).toBeNull();
  day.resolve(historyReply());
  await view.waitForState("ready");
  expect(view.doc.activeElement).toBe(button);
  expect(view.stats()[0]).toBe("60°");
  expect(view.screen.queryByRole("region", { name: "This print" })).toBeNull();
  fireEvent.click(view.screen.getByRole("button", { name: "This print" }));
  await settle();
  await view.waitForState("ready");
  expect(view.screen.getByRole("button", { name: "Part fan", pressed: true })).not.toBeNull();
});

test("a successor never shows the previous graph while loading, even with the same filename", async () => {
  let replaced = false;
  const pending = Promise.withResolvers<Response>();
  const view = live((url) => {
    if (!replaced) return undefined;
    if (url.pathname.endsWith("/current")) return Response.json(selection(nextJob));
    if (url.pathname.endsWith(`/${nextJob}/graph`)) return pending.promise;
    return Response.json(graph());
  });
  await view.waitForState("ready");
  replaced = true;
  view.stream().notice(["1"]);
  await settle();
  await view.waitForState("loading");
  expect(view.screen.queryByRole("img")).toBeNull();
  expect(view.screen.queryByRole("definition")).toBeNull();
  pending.resolve(Response.json(graph(bed, nextJob)));
  await view.waitForState("ready");
  expect(view.screen.getByRole("region", { name: "This print" }).getAttribute("data-job")).toBe(nextJob);
});
