import { expect, type Page } from "@playwright/test";
import { test } from "./browser-stream";
import { card, printer, scope, workshopApi } from "./workshop-fixture";

const bed = { id: "10000000-0000-4000-8000-000000000001", capability: "temperature", label: "Bed" };
const fan = { id: "10000000-0000-4000-8000-000000000002", capability: "fan_speed", label: "Part fan" };
const job = "20000000-0000-4000-8000-000000000042";
const start = "2026-12-08T10:04:00Z";
const end = "2026-12-08T10:46:08Z";
const selection = {
  printer_id: "atlas",
  job_id: job,
  name: "Cable chain bracket",
  printer_name: "Atlas",
  started_at: start,
  ended_at: null,
  recorded: true,
  recorded_at: start,
  threshold: "acceptance",
  outcome: null,
  channels: [bed, fan],
  preferred: { id: bed.id, capability: bed.capability },
};

function answer(channel: typeof bed) {
  const speed = channel === fan;
  const target = speed ? null : 65;
  const points = [55, 60, 56, 58, 63, 60, 61, 62].map((value, index) => ({
    at: `2026-12-08T10:${String([4, 10, 16, 22, 28, 34, 40, 46][index]).padStart(2, "0")}:00Z`,
    quality: "measured",
    value,
    target,
    ...(index === 3 ? { break_before: true } : {}),
  }));
  return {
    printer_id: "atlas",
    job_id: job,
    channel: channel.id,
    capability: channel.capability,
    unit: speed ? "percent" : "celsius",
    from: start,
    to: end,
    as_of: end,
    latest: points.at(-1),
    age_seconds: 8,
    points,
    gaps: [{ from: "2026-12-08T10:17:00Z", to: "2026-12-08T10:22:00Z", reason: speed ? "outage" : "not_captured" }],
    stats: { count: 8, min: 55, max: 63, mean: 59.375 },
    resolution_seconds: null,
  };
}

async function openReadings(page: Page, events: string) {
  await workshopApi(
    page,
    () => [
      printer("atlas", "Atlas", {
        print_readings: true,
        job_state: "printing",
        job_name: "Cable chain bracket",
        job_progress: 0.5,
        job_started_at: Date.parse(start) / 1000,
        bed_temp: 62,
      }),
    ],
    { access: { role: "user", profile: scope, version: 1, printer_ids: [] } },
  );
  await page.route("**/api/printers/events", (route) => route.fulfill({ status: 307, headers: { location: events } }));
  let allowed = true;
  await page.route("**/api/printers/atlas/prints/current?series=bed", (route) =>
    allowed ? route.fulfill({ json: selection }) : route.fulfill({ status: 403 }),
  );
  await page.route(`**/api/printers/atlas/prints/${job}/graph?*`, (route) => {
    const params = new URL(route.request().url()).searchParams;
    const channel = [bed, fan].find((c) => c.id === params.get("channel") && c.capability === params.get("capability"));
    return channel ? route.fulfill({ json: answer(channel) }) : route.fallback();
  });
  const connected = page.waitForResponse(events);
  await page.goto("/");
  await connected;
  return () => {
    allowed = false;
  };
}

for (const width of [1280, 390]) {
  test(`This print keeps keyboard access, chart gaps and focus return at ${width}px`, async ({ page, stream }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 980 });
    const revoke = await openReadings(page, stream.url);
    const tile = card(page, "Atlas").getByRole("button", { name: /^Bed / });
    await tile.focus();
    await page.keyboard.press("Enter");
    const panel = page.getByRole("dialog", { name: "Bed", exact: true });
    const graph = panel.getByRole("region", { name: "This print" });
    await expect(graph.getByRole("img", { name: "Bed history chart" })).toBeVisible();
    await expect(graph.getByRole("listitem")).toHaveAttribute("data-gap", "not_captured");
    await expect(panel.getByRole("spinbutton")).toHaveCount(0);
    const fanButton = graph.getByRole("button", { name: "Part fan" });
    await fanButton.focus();
    await page.keyboard.press("Space");
    await expect(graph.getByRole("img", { name: "Part fan history chart" })).toBeVisible();
    await expect(fanButton).toBeFocused();
    await expect(graph.getByRole("listitem")).toHaveAttribute("data-gap", "outage");
    await page.keyboard.press("Tab");
    const tableButton = graph.getByRole("button", { name: "Table" });
    await expect(tableButton).toBeFocused();
    await page.keyboard.press("Enter");
    const table = graph.getByRole("table", { name: "Part fan history" });
    await expect(table).toBeVisible();
    await expect(table.getByRole("rowheader")).toHaveCount(9);
    await expect(graph.getByRole("button", { name: "Chart" })).toBeFocused();
    expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.keyboard.press("Shift+Tab");
    await expect(graph.getByRole("region", { name: "Part fan samples" })).toBeFocused();
    revoke();
    stream.publish("sampled", { ids: ["atlas"] });
    const warning = page.getByRole("dialog", { name: "Readings unavailable" });
    await expect(warning.getByRole("alert")).toBeFocused();
    await expect(warning.getByRole("table")).toHaveCount(0);
    await expect(warning.getByRole("definition")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(warning).toHaveCount(0);
    await expect(tile).toBeFocused();
  });
}
