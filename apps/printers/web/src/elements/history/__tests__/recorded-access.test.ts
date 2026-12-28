import { expect, test } from "bun:test";
import { fireEvent } from "@testing-library/dom";
import { printerFixture } from "../../../fleet-data/__tests__/printer-fixture";
import { SESSION, settle, status } from "./fixture";
import { bed, fan, firstJob, nextJob } from "./print-fixture";
import { archive, first, recorded, run, second } from "./recorded-fixture";

test.each([401, 403, 404])("a rejected archive read (%d) clears the job, channel and readings", async (code) => {
  let refused = false;
  const view = recorded((url) => (refused && url.pathname.endsWith("/archive") ? status(code) : undefined));
  await view.choose(first);
  await view.choose("View archive");
  await view.waitForState("verified");
  await view.choose("Table");
  refused = true;
  view.stream().dispatchEvent(new MessageEvent("reset"));
  await view.waitForState(code === 404 ? "changed" : "denied");
  expect(view.doc.activeElement).toBe(view.screen.getByRole("alert"));
  expect(view.screen.queryByRole("region", { name: "Recorded print" })).toBeNull();
  expect(view.screen.queryByRole("table")).toBeNull();
  expect(view.screen.queryByRole("button", { name: "Bed" })).toBeNull();
  expect(view.screen.queryByRole("definition")).toBeNull();
  if (code === 404) {
    await view.choose("Print history");
    await view.waitForState("list");
    expect(view.doc.activeElement).toBe(view.button(first));
  }
});

test("a removed printer invalidates the selected run, even while its archive is pending", async () => {
  let removed = false;
  const pending = Promise.withResolvers<Response>();
  const request = Promise.withResolvers<RequestInit>();
  const view = recorded((url, init) => {
    if (removed) return status(404);
    if (!url.pathname.endsWith("/archive")) return undefined;
    request.resolve(init);
    return pending.promise;
  });
  await view.choose(first);
  await view.choose("View archive");
  const { signal } = await request.promise;
  removed = true;
  view.stream().dispatchEvent(new MessageEvent("removed", { data: JSON.stringify({ id: "1" }) }));
  await view.waitForState("changed");
  expect(signal?.aborted).toBe(true);
  pending.resolve(Response.json(archive()));
  await settle();
  expect(view.screen.queryByRole("table")).toBeNull();
  expect(view.state()).toBe("changed");
});

test("a replacement with the same caption cannot inherit an archive", async () => {
  let changed = false;
  const view = recorded((url) =>
    changed && url.pathname.endsWith(firstJob)
      ? Response.json({ ...run(), channels: [{ ...bed, id: fan.id }] })
      : undefined,
  );
  await view.choose(first);
  await view.choose("View archive");
  await view.waitForState("verified");
  changed = true;
  view
    .stream()
    .dispatchEvent(
      new MessageEvent("printer", { data: JSON.stringify(printerFixture({ id: "1", print_readings: true })) }),
    );
  await view.waitForState("changed");
  expect(view.screen.queryByRole("img")).toBeNull();
  expect(view.screen.queryByRole("button", { name: "Bed" })).toBeNull();
});

test("a new session starts from its own page, not the old viewer's selection", async () => {
  const page = Promise.withResolvers<Response>();
  let replaced = false;
  const reads: string[] = [];
  const view = recorded((url) => {
    if (!replaced) return undefined;
    reads.push(url.pathname + url.search);
    return url.pathname.endsWith("/prints") ? page.promise : undefined;
  });
  await view.choose(first);
  await view.choose("View archive");
  await view.waitForState("verified");
  replaced = true;
  view.runtime.setSession({ epoch: 2, access: { role: "user", profile: "reader", version: 1, printer_ids: [] } });
  await view.waitForState("loading");
  expect(reads).toEqual(["/api/printers/prints?limit=25"]);
  expect(view.screen.queryByRole("region", { name: "Recorded print" })).toBeNull();
  page.resolve(Response.json({ prints: [run(nextJob)], next: null }));
  await view.waitForState("list");
  expect(view.screen.queryByRole("button", { name: first })).toBeNull();
  await view.choose(second);
  await view.waitForState("retained");
  expect(view.screen.queryByRole("spinbutton")).toBeNull();
  view.runtime.setSession(null);
  await view.waitForState("denied");
  expect(view.screen.queryByRole("table")).toBeNull();
  replaced = false;
  view.runtime.setSession(SESSION);
  await view.waitForState("list");
  expect(view.button(first)).not.toBeNull();
});

test("a fresh archive read hides the previous response until it is verified again", async () => {
  const pending = Promise.withResolvers<Response>();
  let refreshing = false;
  const view = recorded((url) => (refreshing && url.pathname.endsWith("/archive") ? pending.promise : undefined));
  await view.choose(first);
  await view.choose("View archive");
  await view.waitForState("verified");
  refreshing = true;
  view.stream().dispatchEvent(new MessageEvent("reset"));
  await view.waitForState("loading");
  expect(view.screen.queryByRole("table")).toBeNull();
  pending.resolve(Response.json(archive()));
  await view.waitForState("verified");
  expect(view.detail().getAttribute("data-job")).toBe(firstJob);
  expect(view.screen.getByRole("cell", { name: "61 °C" })).not.toBeNull();
});

test("if the selected job vanishes from the page, return to the history heading", async () => {
  let gone = false;
  const view = recorded((url) =>
    gone && url.pathname.endsWith("/prints") ? Response.json({ prints: [], next: null }) : undefined,
  );
  await view.choose(first);
  await view.waitForState("retained");
  gone = true;
  await view.choose("Print history");
  await view.waitForState("empty");
  expect(view.doc.activeElement === view.screen.getByRole("heading", { name: "Print history" })).toBe(true);
});

test("leaving a pending archive aborts the read; a late reply cannot replace the new job", async () => {
  const old = Promise.withResolvers<Response>();
  const request = Promise.withResolvers<RequestInit>();
  const view = recorded((url, init) => {
    if (!url.pathname.endsWith(`${firstJob}/archive`)) return undefined;
    request.resolve(init);
    return old.promise;
  });
  await view.choose(first);
  await view.choose("View archive");
  const { signal } = await request.promise;
  await view.choose("Print history");
  await view.choose(second);
  await view.waitForState("retained");
  expect(signal?.aborted).toBe(true);
  old.resolve(Response.json(archive()));
  await settle();
  expect(view.detail().getAttribute("data-job")).toBe(nextJob);
  expect(view.detail().getAttribute("data-source")).toBe("retained");
});

test("closing a reading or switching the channel cancels any private response", async () => {
  const old = Promise.withResolvers<Response>();
  const request = Promise.withResolvers<RequestInit>();
  const view = recorded((url, init) => {
    if (!url.pathname.endsWith("/archive") || url.searchParams.get("channel") !== bed.id) return undefined;
    request.resolve(init);
    return old.promise;
  });
  await view.choose(first);
  await view.choose("View archive");
  const { signal } = await request.promise;
  await view.choose("Part fan");
  await view.waitForState("verified");
  expect(signal?.aborted).toBe(true);
  old.resolve(Response.json(archive()));
  await settle();
  expect(view.screen.getByRole("table", { name: "Part fan history" })).not.toBeNull();
  fireEvent.keyDown(view.button("Back"), { key: "Escape" });
  await view.waitForState("retained");
  const stream = view.stream();
  view.panel.remove();
  expect(stream.closed).toBe(true);
  view.doc.body.append(view.panel);
  await view.waitForState("list");
  expect(view.screen.queryByRole("table")).toBeNull();
});
