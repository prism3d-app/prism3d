import { expect, test } from "bun:test";
import { fireEvent, waitFor } from "@testing-library/dom";
import { fixture, SESSION, settle, status } from "./fixture";
import { bed, end, fan, firstJob, graph, live, selection, start } from "./print-fixture";

test("no print requests are made if the installation has lost Printers", async () => {
  const view = fixture(undefined, { installed: [] }).mount({ printReadings: true });
  await view.waitForState("not-installed");
  expect(view.screen.getByRole("status")).not.toBeNull();
  expect(view.screen.queryByRole("img")).toBeNull();
});

test("no current print does not request device data or invent a print", async () => {
  const view = live(() => status(404));
  await view.waitForState("idle");
  expect(view.screen.queryByRole("img")).toBeNull();
  expect(view.screen.queryByRole("definition")).toBeNull();
  expect(view.screen.getByRole("button", { name: "24 h", pressed: false })).not.toBeNull();
});

test("provisional warm-up can have no channels, then gain channels without qualifying", async () => {
  let current = selection();
  const view = live((url) =>
    url.pathname.endsWith("/current")
      ? Response.json({ ...current, recorded: false, recorded_at: null, threshold: "first_flow", preferred: null })
      : undefined,
  );
  current = { ...current, channels: [] };
  await view.waitForState("choose");
  expect(view.screen.queryByRole("group", { name: "Reading" })).toBeNull();
  current = selection();
  view.stream().notice(["1"]);
  fireEvent.click(await view.screen.findByRole("button", { name: "Bed" }));
  await view.waitForState("ready");
  expect(view.panel.querySelector("[data-qualification]")?.getAttribute("data-qualification")).toBe("provisional");
  expect(view.stats()[0]).toBe("61 °C");
});

test("duplicate or missing labels keep distinct channel choices", async () => {
  const channels = [
    { ...bed, label: null },
    { ...fan, label: "Part fan" },
    { ...fan, id: "20000000-0000-4000-8000-000000000003" },
  ];
  const view = live((url) =>
    url.pathname.endsWith("/current") ? Response.json({ ...selection(), channels }) : undefined,
  );
  await view.waitForState("ready");
  expect(view.screen.getByRole("button", { name: "Temperature · 00000001", pressed: true })).not.toBeNull();
  expect(view.screen.getByRole("button", { name: "Part fan · 00000002" })).not.toBeNull();
  expect(view.screen.getByRole("button", { name: "Part fan · 00000003" })).not.toBeNull();
});

test.each([401, 403, 404])("a graph refusal %d clears the job and moves focus to the warning", async (code) => {
  let refused = false;
  const view = live((url) => (refused && url.pathname.endsWith("/graph") ? status(code) : undefined));
  await view.waitForState("ready");
  view.screen.getByRole<HTMLButtonElement>("button", { name: "Bed" }).focus();
  refused = true;
  view.stream().notice(["1"]);
  const alert = await view.screen.findByRole("alert");
  expect(view.doc.activeElement).toBe(alert);
  expect(view.state()).toBe(code === 404 ? "changed" : "denied");
  expect(view.screen.queryByRole("table")).toBeNull();
  expect(view.screen.getByRole("region", { name: "This print" }).hasAttribute("data-job")).toBe(false);
  expect(view.screen.queryByRole("definition")).toBeNull();
  expect(view.screen.queryByRole("button", { name: "Bed" })).toBeNull();
});

test("retry after a lost binding waits for a fresh selection before showing any job", async () => {
  let retry = false;
  const current = Promise.withResolvers<Response>();
  const view = live((url) => {
    if (retry) return url.pathname.endsWith("/current") ? current.promise : Response.json(graph());
    return url.pathname.endsWith("/graph") ? status(404) : undefined;
  });
  await view.waitForState("changed");
  retry = true;
  fireEvent.click(view.screen.getByRole("button", { name: "Try again" }));
  await settle();
  expect(view.state()).toBe("loading");
  expect(view.screen.getByRole("region", { name: "This print" }).hasAttribute("data-job")).toBe(false);
  current.resolve(status(404));
  await view.waitForState("idle");
  expect(view.screen.queryByRole("table")).toBeNull();
});

test("a delayed answer after a session switch never becomes the next viewer's graph", async () => {
  const pending = Promise.withResolvers<Response>();
  let next = false;
  const reads: string[] = [];
  const view = live((url) => {
    if (!next) return url.pathname.endsWith("/graph") ? pending.promise : undefined;
    reads.push(url.pathname + url.search);
    return status(403);
  });
  await view.screen.findByRole("button", { name: "Bed" });
  next = true;
  view.runtime.setSession({ ...SESSION, epoch: 2 });
  await view.waitForState("denied");
  expect(reads).toEqual(["/api/printers/1/prints/current?series=bed"]);
  pending.resolve(Response.json(graph()));
  await settle();
  expect(view.screen.queryByRole("img")).toBeNull();
  view.runtime.setSession(null);
  await view.waitForState("signed-out");
  expect(view.doc.activeElement).toBe(view.screen.getByRole("alert"));
  expect(view.stream().closed).toBe(true);
});

test("a card attempt change clears the first print before the new selection resolves", async () => {
  let pending = false;
  const answer = Promise.withResolvers<Response>();
  const view = live((url) => (pending && url.pathname.endsWith("/current") ? answer.promise : undefined));
  await view.waitForState("ready");
  pending = true;
  view.panel.setAttribute("print-start", "123");
  await view.waitForState("loading");
  expect(view.screen.queryByRole("img")).toBeNull();
  expect(view.screen.getByRole("region", { name: "This print" }).hasAttribute("data-job")).toBe(false);
  answer.resolve(status(404));
  await view.waitForState("idle");
});

test("a reset after a reconnect replaces the open chart and equivalent table together", async () => {
  let value = 61;
  const view = live((url) => {
    if (!url.pathname.endsWith("/graph")) return undefined;
    const base = graph();
    const latest = { ...base.latest, value };
    return Response.json({
      ...base,
      latest,
      points: [latest],
      stats: { count: 1, min: value, max: value, mean: value },
    });
  });
  await view.waitForState("ready");
  view.stream().dispatchEvent(new Event("open"));
  await settle();
  const tile = view.screen.getByRole<HTMLButtonElement>("button", { name: "Bed" });
  tile.focus();
  for (const [event, reading] of [
    ["sampled", 63],
    ["error", 64],
    ["open", 66],
    ["reset", 67],
  ] as const) {
    value = reading;
    if (event === "sampled") view.stream().notice(["1"]);
    else view.stream().dispatchEvent(new Event(event));
    await waitFor(() => expect(view.stats()[0]).toBe(`${reading} °C`), { container: view.panel });
    expect(view.screen.getByRole("cell", { name: `${reading} °C` })).not.toBeNull();
    expect(view.doc.activeElement).toBe(tile);
  }
});

test("a late graph for another channel cannot replace the selected one", async () => {
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<RequestInit>();
  const view = live((url, init) => {
    if (url.searchParams.get("channel") !== bed.id) return undefined;
    started.resolve(init);
    return pending.promise;
  });
  const { signal } = await started.promise;
  fireEvent.click(view.screen.getByRole("button", { name: "Part fan" }));
  await view.waitForState("ready");
  expect(signal?.aborted).toBe(true);
  pending.resolve(Response.json(graph()));
  await settle();
  expect(view.stats()[0]).toBe("0%");
});

test.each(["current", "graph"])("the %s read can recover on retry and clears when disconnected", async (endpoint) => {
  let failed = true;
  const view = live((url) => (failed && url.pathname.endsWith(`/${endpoint}`) ? status(503) : undefined));
  await view.waitForState("failed");
  expect(view.screen.queryByRole("img")).toBeNull();
  failed = false;
  fireEvent.click(view.screen.getByRole("button", { name: "Try again" }));
  await view.waitForState("ready");
  expect(view.stats()[0]).toBe("61 °C");
  view.panel.remove();
  expect(view.stream().closed).toBe(true);
});

test("sampling and reconnect target the current attempt; a reset can replace the selection", async () => {
  let state: "normal" | "pruned" | "budget" | "idle" = "normal";
  const view = live((url) => {
    if (state === "idle") return status(404);
    if (!url.pathname.endsWith(`/${firstJob}/graph`)) return undefined;
    if (state === "budget") return Response.json({ code: "point_budget" }, { status: 422 });
    if (state === "pruned")
      return Response.json({
        ...graph(),
        points: [],
        latest: null,
        age_seconds: null,
        stats: null,
        gaps: [{ from: start, to: end, reason: "expired" }],
      });
    return undefined;
  });
  await view.waitForState("ready");
  state = "pruned";
  view.stream().notice(["other"]);
  await settle();
  expect(view.stats()[0]).toBe("61 °C");
  view.stream().notice(["1"]);
  await waitFor(() => expect(view.screen.queryByRole("definition")).toBeNull(), { container: view.panel });
  expect(view.screen.getByRole("listitem").getAttribute("data-gap")).toBe("expired");
  state = "budget";
  view.stream().dispatchEvent(new Event("open"));
  await view.waitForState("budget");
  expect(view.screen.queryByRole("img")).toBeNull();
  state = "idle";
  view.stream().dispatchEvent(new MessageEvent("reset"));
  await view.waitForState("idle");
});
