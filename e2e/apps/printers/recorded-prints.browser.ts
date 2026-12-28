import { expect, type Page } from "@playwright/test";
import { test } from "./browser-stream";
import { printer, workshopApi } from "./workshop-fixture";

const failed = {
  printer_id: "30000000-0000-4000-8000-000000000001",
  job_id: "20000000-0000-4000-8000-000000000038",
  printer_name: "Atlas",
  name: "bracket.gcode",
  threshold: "acceptance",
  recorded: true,
  recorded_at: "2026-04-12T10:00:00Z",
  started_at: "2026-04-12T10:00:00Z",
  ended_at: "2026-04-12T10:20:00Z",
  outcome: "failed",
};
const retry = {
  ...failed,
  job_id: "20000000-0000-4000-8000-000000000039",
  recorded_at: "2026-04-12T11:00:00Z",
  started_at: "2026-04-12T11:00:00Z",
  ended_at: "2026-04-12T11:42:00Z",
  outcome: "succeeded",
};
const bed = { id: "10000000-0000-4000-8000-000000000001", capability: "temperature", label: "Bed" };
const fan = { id: "10000000-0000-4000-8000-000000000002", capability: "fan_speed", label: "Part fan" };
const channels = [bed, fan];
const jobPath = `/api/printers/${failed.printer_id}/prints/${failed.job_id}`;

async function readings(page: Page, channel: typeof bed) {
  const { id, capability } = channel;
  const interval = {
    printer_id: failed.printer_id,
    job_id: failed.job_id,
    channel: id,
    capability,
    unit: channel === bed ? "celsius" : "percent",
    from: failed.started_at,
    to: failed.ended_at,
  };
  const wholePrint = (source: "graph" | "archive") => (url: URL) =>
    url.pathname === `${jobPath}/${source}` &&
    url.searchParams.size === 2 &&
    url.searchParams.get("channel") === id &&
    url.searchParams.get("capability") === capability;
  await page.route(wholePrint("graph"), (route) =>
    route.fulfill({
      json: {
        ...interval,
        as_of: "2026-10-12T10:00:00Z",
        latest: null,
        age_seconds: null,
        points: [],
        gaps: [{ from: interval.from, to: interval.to, reason: "expired" }],
        stats: null,
        resolution_seconds: null,
      },
    }),
  );
  const target = channel === bed ? 65 : null;
  await page.route(wholePrint("archive"), (route) =>
    route.fulfill({
      json: {
        ...interval,
        state: "verified_partial",
        observations: [
          { at: "2026-04-12T10:01:00Z", quality: "measured", value: channel === bed ? 51.25 : 0, target },
          { at: "2026-04-12T10:18:00Z", quality: "measured", value: channel === bed ? 63.5 : 37.25, target },
        ],
        session_gaps: [{ from: "2026-04-12T10:05:00Z", to: "2026-04-12T10:12:00Z", reason: "disabled" }],
      },
    }),
  );
}

async function openFleet(page: Page, events: string) {
  await workshopApi(page, () => [printer(failed.printer_id, "Atlas", { print_readings: true })], {
    access: { role: "guest" },
  });
  await page.route("**/api/printers/events", (route) => route.fulfill({ status: 307, headers: { location: events } }));
  await page.route("**/api/printers/prints?limit=25", (route) =>
    route.fulfill({ json: { prints: [retry, failed], next: null } }),
  );
  // Only the older, failed attempt has a detail response. Following the filename or latest run cannot work.
  await page.route(`**${jobPath}`, (route) => route.fulfill({ json: { ...failed, channels } }));
  for (const channel of channels) await readings(page, channel);
  const writes: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/printers") && request.method() !== "GET") {
      writes.push(`${request.method()} ${pathname}`);
    }
  });
  const connected = page.waitForResponse(events);
  await page.goto("/");
  await connected;
  return writes;
}

test("an idle phone tile opens history and clears the selected archive if access is revoked", async ({
  page,
  stream,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const writes = await openFleet(page, stream.url);
  await page.getByRole("button", { name: /^Bed / }).click();
  const tile = page.getByRole("dialog", { name: "Bed" });
  await tile.getByRole("button", { name: "Print history" }).click();
  await expect(tile).toHaveCount(0);
  const panel = page.getByRole("region", { name: "History", exact: true });
  await panel.getByRole("button", { name: /Atlas · Run 00000038/ }).click();
  await panel.getByRole("button", { name: "View archive" }).click();
  await expect(panel.getByRole("table", { name: "Bed history" })).toHaveCount(1);
  await page.route(`**${jobPath}`, (route) => route.fulfill({ status: 403 }));
  stream.publish("reset", {});
  await expect(panel.getByRole("alert")).toBeFocused();
  await expect(panel.getByRole("region", { name: "Recorded print" })).toHaveCount(0);
  await expect(panel.getByRole("table")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Print history", exact: true })).toBeFocused();
  expect(writes).toEqual([]);
});

for (const width of [1280, 390]) {
  test(`a guest inspects the failed run's archive by keyboard at ${width}px`, async ({ page, stream }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 980 });
    const writes = await openFleet(page, stream.url);
    const history = page.getByRole("button", { name: "Print history", exact: true });
    await history.press("Enter");
    const panel = page.getByRole("region", { name: "History", exact: true });
    await expect(panel.getByRole("heading", { name: "Print history" })).toBeVisible();
    await expect(panel.getByRole("button", { name: /Atlas · Run 00000039/ })).toBeVisible();
    const run = panel.getByRole("button", { name: /Atlas · Run 00000038/ });
    expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await run.press("Enter");

    const print = panel.getByRole("region", { name: "Recorded print" });
    const selectedBed = print.getByRole("button", { name: "Bed", pressed: true });
    await expect(selectedBed).toBeVisible();
    await expect(print.getByRole("listitem")).toHaveAttribute("data-gap", "expired");
    await expect(panel.getByRole("spinbutton")).toHaveCount(0);
    await panel.getByRole("button", { name: "View archive" }).press("Enter");
    await expect(print.getByRole("img", { name: "Bed history chart" })).toBeVisible();
    const gap = print.getByRole("listitem").getByRole("time");
    await expect(gap.first()).toHaveAttribute("datetime", "2026-04-12T10:05:00Z");
    await expect(gap.last()).toHaveAttribute("datetime", "2026-04-12T10:12:00Z");

    const partFan = print.getByRole("button", { name: "Part fan" });
    await selectedBed.focus();
    await page.keyboard.press("Tab");
    await expect(partFan).toBeFocused();
    await page.keyboard.press("Space");
    await expect(print.getByRole("img", { name: "Part fan history chart" })).toBeVisible();
    await expect(partFan).toBeFocused();
    await print.getByRole("button", { name: "Table", exact: true }).press("Enter");
    await expect(print.getByRole("button", { name: "Chart", exact: true })).toBeFocused();
    await expect(print.getByRole("img")).toHaveCount(0);
    const table = print.getByRole("table", { name: "Part fan history" });
    await expect(table.getByRole("cell", { name: "0%", exact: true })).toBeVisible();
    await expect(table.getByRole("cell", { name: "37.25%", exact: true })).toBeVisible();
    expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

    await panel.getByRole("button", { name: "Back", exact: true }).press("Enter");
    await expect(print.getByRole("listitem")).toHaveAttribute("data-gap", "expired");
    await expect(partFan).toHaveAttribute("aria-pressed", "true");
    await panel.getByRole("button", { name: "Print history", exact: true }).press("Enter");
    await expect(run).toBeFocused();
    await panel.getByRole("button", { name: "Close", exact: true }).press("Enter");
    await expect(history).toBeFocused();
    expect(writes).toEqual([]);
  });
}
