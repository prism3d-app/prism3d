import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { printerFixture } from "../../../../apps/printers/web/src/fleet-data/__tests__/printer-fixture";
import { placePublished } from "../../src/release/document";
import { fakeApi } from "./fake-api";
import { setReleaseSession } from "./release-document";

const a = printerFixture({ id: "atlas", name: "Atlas", location: "Bench", bed_temp: 62 });
const b = printerFixture({ id: "bench", name: "Bench", location: "Studio", job_state: "printing", job_progress: 0.41 });
const c = printerFixture({ id: "core", name: "Core", location: "Bench", status: "unavailable" });
const mounted: HTMLElement[] = [];
afterEach(() => {
  for (const node of mounted.splice(0)) node.remove();
});

const fleetRoute = "GET /api/printers";
const dueRoute = "GET /api/printers/maintenance-due";
const display = "GET /api/printers/display-preference";
const camera = "GET /api/printers/camera-preferences";
const displayBody = (layout: string) => ({ default_view: layout, profile_scope: "fixture" });
const monitor = { role: "user", profile: "fixture", version: 1, printer_ids: [] } as const;

async function mount(routes: Parameters<typeof fakeApi>[0] = {}, tag = "printers-fleet") {
  const api = fakeApi({ [fleetRoute]: { body: [a, b, c] }, "GET /api/printer-models": { body: [a.model] }, ...routes });
  const stream = api.stream("/api/printers/events");
  const node = await placePublished("printers", tag);
  mounted.push(node);
  document.body.append(node);
  const page = within(node);
  return { api, node, page, stream };
}

const names = (page: ReturnType<typeof within>) =>
  page.queryAllByRole("article").map((card: HTMLElement) => card.getAttribute("aria-label"));

const entry = { name: "Print history" };
const recorded = { ...a, print_readings: true };

function mountHistory() {
  setReleaseSession({ epoch: 1, access: monitor });
  return mount(
    {
      [fleetRoute]: { body: [recorded, b] },
      "GET /api/printers/prints": { body: { prints: [], next: null } },
    },
    "printers-workshop",
  );
}

async function closeHistory(page: ReturnType<typeof within>) {
  const history = await page.findByRole("region", { name: "History" });
  await waitFor(() => expect(history.getAttribute("data-history-state")).toBe("empty"));
  fireEvent.click(within(history).getByRole("button", { name: "Close" }));
}

async function openFromBed(page: ReturnType<typeof within>) {
  const bed = await page.findByRole("button", { name: /^Bed / });
  fireEvent.click(bed);
  const dialog = await page.findByRole("dialog", { name: "Bed" });
  fireEvent.click(await within(dialog).findByRole("button", entry));
  return bed;
}

test("history returns to the opening reading tile, then to the header on a separate visit", async () => {
  const { page } = await mountHistory();
  const bed = await openFromBed(page);
  await closeHistory(page);
  await waitFor(() => expect(document.activeElement === bed).toBe(true));
  expect(bed.getAttribute("aria-expanded")).toBe("false");
  const header = page.getByRole("button", entry);
  fireEvent.click(header);
  await closeHistory(page);
  await waitFor(() => expect(document.activeElement === header).toBe(true));
});

test("a return refresh that removes the opening tile moves focus to the fleet history button", async () => {
  const { api, page } = await mountHistory();
  const bed = await openFromBed(page);
  const refresh = Promise.withResolvers<{ body: (typeof b)[] }>();
  api.route(fleetRoute, () => refresh.promise);
  await closeHistory(page);
  await waitFor(() => expect(document.activeElement === bed).toBe(true));
  refresh.resolve({ body: [{ ...recorded, bed_temp: null }] });
  await waitFor(() => expect(bed.isConnected).toBe(false));
  await waitFor(() => expect(document.activeElement === page.getByRole("button", entry)).toBe(true));
});

test("a return to a loading fleet focuses its heading until the advertised entry renders", async () => {
  const refresh = Promise.withResolvers<{ body: (typeof a)[] }>();
  const { node, page } = await mount({ [fleetRoute]: () => refresh.promise });
  const heading = await page.findByRole("heading", { name: "Printers" });
  const detail = { focus: { opener: document.createElement("button"), fallback: ".printers-fleet-history" } };
  node.dispatchEvent(new CustomEvent("printers-fleet-return", { detail }));
  await waitFor(() => expect(document.activeElement === heading).toBe(true));
  refresh.resolve({ body: [recorded] });
  const header = await page.findByRole("button", entry);
  await waitFor(() => expect(document.activeElement === header).toBe(true));
});

test("Fitted opens an inventory-only view and Close restores focus to that printer card", async () => {
  setReleaseSession({ epoch: 1, access: monitor });
  const { page } = await mount(
    {
      [fleetRoute]: { body: [a] },
      "GET /api/printers/parts/fitted": { body: [] },
      "GET /api/printers/parts": { body: [] },
    },
    "printers-workshop",
  );
  const opener = await page.findByRole("button", { name: "Fitted parts for Atlas" });
  fireEvent.click(opener);
  const fitted = within(await page.findByRole("region", { name: "Fitted · Atlas" }));
  await fitted.findByText("Plate · Not recorded");
  expect(page.queryByRole("article", { name: "Atlas" })).toBeNull();
  fireEvent.click(fitted.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(document.activeElement).toBe(opener));
});

test("history returns focus to the fleet heading if the restored list no longer offers history", async () => {
  const { api, page } = await mountHistory();
  fireEvent.click(await page.findByRole("button", entry));
  api.route(fleetRoute, { body: [a] });
  await closeHistory(page);
  await waitFor(() => expect(names(page)).toEqual(["Atlas"]));
  expect(page.queryByRole("button", entry)).toBeNull();
  const heading = page.getByRole("heading", { name: "Printers" });
  await waitFor(() => expect(document.activeElement === heading).toBe(true));
});

test.each([503, 429])("a %i list refresh preserves the advertised history route and return focus", async (status) => {
  const { api, page, stream } = await mountHistory();
  await page.findByRole("button", entry);
  api.route(fleetRoute, { status });
  stream.send("reset", {});
  await page.findByRole("alert");
  const header = page.getByRole("button", entry);
  fireEvent.click(header);
  await closeHistory(page);
  await waitFor(() => expect(document.activeElement === header).toBe(true));
});

test.each([401, 403])("a %i list denial hides the retained history entry until recovery", async (status) => {
  const { api, page, stream } = await mountHistory();
  await page.findByRole("button", entry);
  api.route(fleetRoute, { status });
  stream.send("reset", {});
  await waitFor(() => expect(page.queryByRole("button", entry) === null).toBe(true));
  api.route(fleetRoute, { body: [recorded] });
  stream.send("reset", {});
  fireEvent.click(await page.findByRole("button", entry));
  await closeHistory(page);
});

test("filters and group restrictions return after a whole-fleet search is cleared", async () => {
  const { page } = await mount();
  await page.findByRole("article", { name: "Atlas" });
  expect(names(page)).toEqual(["Bench", "Atlas", "Core"]);
  fireEvent.click(page.getByRole("checkbox", { name: "Hide offline" }));
  await waitFor(() => expect(names(page)).toEqual(["Bench", "Atlas"]));
  const groups = page.getByRole<HTMLSelectElement>("combobox", { name: "Group by" });
  fireEvent.change(groups, { target: { value: "location" } });
  const only = await page.findByRole<HTMLSelectElement>("combobox", { name: "Only show" });
  fireEvent.change(only, { target: { value: "named:Bench" } });
  await waitFor(() => expect(names(page)).toEqual(["Atlas"]));
  const search = page.getByRole("textbox", { name: "Find a printer" });
  fireEvent.input(search, { target: { value: "Core" } });
  await waitFor(() => expect(names(page)).toEqual(["Core"]));
  expect(page.getByRole<HTMLButtonElement>("button", { name: "Offline: 1" }).disabled).toBe(true);
  fireEvent.click(page.getByRole("button", { name: "Clear search" }));
  await waitFor(() => expect(names(page)).toEqual(["Atlas"]));
  expect(document.activeElement).toBe(search);
});

test("independent Cards and Compact disclosures survive switching layout and the Add form", async () => {
  const { api, page } = await mount({ [display]: { body: displayBody("compact") } }, "printers-workshop");
  const show = () => page.findByRole("button", { name: "Show details, Atlas" });
  const hide = () => page.findByRole("button", { name: "Hide details, Atlas" });
  fireEvent.click(await show());
  await hide();
  fireEvent.click(page.getByRole("button", { name: "Cards" }));
  fireEvent.click(await hide());
  await show();
  fireEvent.click(page.getByRole("button", { name: "Compact" }));
  await hide();
  fireEvent.click(page.getByRole("button", { name: "Add printer" }));
  await page.findByRole("heading", { name: "Add printer" });
  fireEvent.click(page.getByRole("button", { name: "Cancel" }));
  await hide();
  fireEvent.click(page.getByRole("button", { name: "Cards" }));
  await show();
  expect(api.sent("PUT", "/api/printers/display-preference")).toEqual([]);
});

test("a User returns from recorded history to the filtered fleet, but a replacement session starts fresh", async () => {
  setReleaseSession({ epoch: 1, access: monitor });
  const { api, page, stream } = await mount(
    {
      "GET /api/printers/prints": { body: { prints: [], next: null } },
    },
    "printers-workshop",
  );
  await page.findByRole("article", { name: "Atlas" });
  expect(page.queryByRole("button", entry)).toBeNull();
  fireEvent.click(page.getByRole("button", { name: "Idle: 1" }));
  api.route(fleetRoute, { body: [a, b, { ...c, print_readings: true }] });
  stream.send("reset", {});
  const button = await page.findByRole("button", entry);
  expect(names(page)).toEqual(["Atlas"]);
  fireEvent.click(button);
  const history = await page.findByRole("region", { name: "History" });
  expect(page.queryByRole("region", { name: "Fleet" })).toBeNull();
  await waitFor(() => expect(history.getAttribute("data-history-state")).toBe("empty"));
  fireEvent.click(within(history).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(document.activeElement === button).toBe(true));
  expect(names(page)).toEqual(["Atlas"]);
  fireEvent.click(button);
  expect((await page.findByRole("region", { name: "History" })) === history).toBe(false);
  api.route(fleetRoute, { body: [a, b, c] });
  setReleaseSession({ epoch: 2, access: monitor });
  await page.findByRole("article", { name: "Core" });
  expect(page.queryByRole("region", { name: "History" })).toBeNull();
  expect(page.queryByRole("button", entry)).toBeNull();
});

test("a replacement Workshop session cancels the previous reader's archive and starts with its own list", async () => {
  const run = {
    printer_id: a.id,
    printer_name: a.name,
    name: "bracket.gcode",
    job_id: "10000000-0000-4000-8000-000000000042",
    threshold: "acceptance",
    recorded: true,
    recorded_at: "2026-12-08T10:00:00Z",
    started_at: "2026-12-08T10:00:00Z",
    ended_at: "2026-12-08T11:00:00Z",
    outcome: "failed",
  };
  const bed = { id: "20000000-0000-4000-8000-000000000001", capability: "temperature", label: "Bed" };
  const path = `/api/printers/${a.id}/prints/${run.job_id}`;
  const list = "GET /api/printers/prints";
  const pending = Promise.withResolvers<{ status: number }>();
  let signal: AbortSignal | null | undefined;
  const { api, page } = await mount(
    {
      [fleetRoute]: { body: [recorded] },
      [list]: { body: { prints: [run], next: null } },
      [`GET ${path}`]: { body: { ...run, channels: [bed] } },
      [`GET ${path}/graph`]: { status: 503 },
      [`GET ${path}/archive`]: (_, init) => {
        signal = init?.signal;
        return pending.promise;
      },
    },
    "printers-workshop",
  );
  fireEvent.click(await page.findByRole("button", entry));
  const row = { name: "Atlas · Run 00000042" };
  fireEvent.click(await page.findByRole("button", row));
  await page.findByRole("alert");
  fireEvent.click(page.getByRole("button", { name: "View archive" }));
  await waitFor(() => expect(signal?.aborted).toBe(false));
  api.route(list, { body: { prints: [], next: null } });
  setReleaseSession({ epoch: 2, access: monitor });
  await waitFor(() => expect(signal?.aborted).toBe(true));
  pending.resolve({ status: 403 });
  fireEvent.click(await page.findByRole("button", entry));
  const history = await page.findByRole("region", { name: "History" });
  await waitFor(() => expect(history.getAttribute("data-history-state")).toBe("empty"));
  expect(page.queryByRole("button", row)).toBeNull();
  expect(page.queryByRole("region", { name: "Recorded print" })).toBeNull();
  expect(api.sent("GET", `${path}/archive`)).toHaveLength(1);
});

test("maintenance changes remove the quiet link without changing fleet status", async () => {
  const { api, page, stream } = await mount({ [dueRoute]: { body: { counts: { core: 1 } } } });
  const card = await page.findByRole("article", { name: "Core" });
  const core = within(card);
  const linkName = "1 maintenance task due";
  expect((await core.findByRole("link", { name: linkName })).getAttribute("href")).toBe(
    "/printers/maintenance?printer=core",
  );
  const offline = page.getByRole("button", { name: "Offline: 1" });
  expect(offline.getAttribute("aria-pressed")).toBe("false");
  const compact = page.getByRole("button", { name: "Compact" });
  fireEvent.click(compact);
  await waitFor(() => expect(compact.getAttribute("aria-pressed")).toBe("true"));
  const link = core.getByRole("link", { name: linkName });

  api.route(dueRoute, { body: { counts: {} } });
  stream.send("maintenance", {});
  await waitFor(() => expect(link.isConnected).toBe(false));
  expect(card.isConnected).toBe(true);
  expect(core.queryByRole("link", { name: linkName })).toBeNull();
  expect(page.getByRole("button", { name: "Offline: 1" }).getAttribute("aria-pressed")).toBe("false");
  expect(page.getByRole("button", { name: "Needs attention: 0" }).getAttribute("aria-pressed")).toBe("false");
});

test("the fleet reads reminders only after a shared printer is available", async () => {
  const { api, page, stream } = await mount({
    [fleetRoute]: { body: [] },
    [dueRoute]: { body: { counts: { core: 1 } } },
  });
  await page.findByRole("heading", { name: "No printers yet" });
  expect(api.sent("GET", "/api/printers/maintenance-due")).toEqual([]);

  stream.send("printer", c);
  const core = within(await page.findByRole("article", { name: "Core" }));
  await core.findByRole("link", { name: "1 maintenance task due" });
  expect(api.sent("GET", "/api/printers/maintenance-due")).toHaveLength(1);
});

test("a fleet outage keeps the last card until a real SSE reset recovers it", async () => {
  const { api, page, stream } = await mount();
  await page.findByRole("article", { name: "Atlas" });
  expect(stream.opened()).toBe(1);
  api.route(fleetRoute, { status: 503 });
  stream.send("reset", {});
  await page.findByRole("alert");
  expect(page.getByRole("article", { name: "Atlas" }).isConnected).toBe(true);
  api.route(fleetRoute, { body: [b] });
  stream.send("reset", {});
  await waitFor(() => expect(names(page)).toEqual(["Bench"]));
  expect(page.queryByRole("alert")).toBeNull();
});

test("camera preference failure can recover and hide rows without cameras without changing totals", async () => {
  const { api, page } = await mount({ [camera]: { status: 503 } });
  await page.findByRole("article", { name: "Atlas" });
  fireEvent.click(page.getByRole("button", { name: "Cameras" }));
  const warning = within(await page.findByRole("alert"));
  api.route(camera, {
    body: {
      profile_scope: "fixture",
      live_feeds: "paused",
      max_live_feeds: 2,
      max_fps: 5,
      snapshot_interval_seconds: 10,
      show_without_camera: false,
    },
  });
  fireEvent.click(warning.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(names(page)).toEqual([]));
  expect(page.getByRole("button", { name: "All printers: 3" }).getAttribute("aria-pressed")).toBe("true");
});

test("a User with no printer grant still gets personal preferences but no Add action", async () => {
  setReleaseSession({ epoch: 5, access: monitor });
  const { page } = await mount({ [display]: { body: displayBody("compact") } });
  await page.findByRole("article", { name: "Atlas" });
  await page.findByRole("button", { name: "Compact", pressed: true });
  expect(page.queryByRole("button", { name: "Add printer" })).toBeNull();
});
