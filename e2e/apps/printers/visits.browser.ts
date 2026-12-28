import { expect, type Page, type WebSocketRoute } from "@playwright/test";
import type { Calibration } from "../../../apps/printers/web/src/elements/plate-check/model";
import type { Camera } from "../../../apps/printers/web/src/fleet-data/camera";
import { expectCleanVisits, leavePage, openPage, watchVisits } from "../visits";
import { test } from "./browser-stream";
import { card, printer, workshopApi } from "./workshop-fixture";

// Sent over a WebSocket, which the test can see close.
const camera: Camera = { kind: "usb", shown: "USB camera", revision: "first" };

/** One printing, one idle, both with live feeds, over a real event stream. */
async function liveFleet(page: Page, stream: string, layout: "cards" | "cameras") {
  const fleet = [
    printer("atlas", "Atlas", { camera, job_state: "printing", job_progress: 0.62, job_name: "bracket.3mf" }),
    printer("lab", "Lab", { camera }),
  ];
  await workshopApi(page, () => fleet, { layout });
  await page.route("**/api/printers/events", (route) => route.fulfill({ status: 307, headers: { location: stream } }));
  const feeds = new Set<WebSocketRoute>();
  await page.routeWebSocket(/\/api\/printers\/[^/]+\/camera\/stream(\?|$)/, (socket) => {
    feeds.add(socket);
    socket.onClose(() => feeds.delete(socket));
  });
  await watchVisits(page);
  await page.goto("/");
  return { fleet, feeds };
}

for (const layout of ["cards", "cameras"] as const) {
  test(`opening and leaving the fleet repeatedly in ${layout} leaves no feed, stream or timer`, async ({
    page,
    stream,
  }) => {
    const { feeds } = await liveFleet(page, stream.url, layout);
    await expectCleanVisits(page, async () => {
      await expect(page.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();
      await expect(page.getByRole("main").getByText("Atlas", { exact: true }).first()).toBeVisible();
      if (layout === "cameras") await expect.poll(() => feeds.size).toBeGreaterThan(0);
    });
    await expect.poll(() => feeds.size).toBe(0);
  });
}

test("the fleet shows current printers and accepts input when it is opened again", async ({ page, stream }) => {
  const { fleet } = await liveFleet(page, stream.url, "cards");
  await expect(card(page, "Atlas")).toBeVisible();
  await leavePage(page);
  fleet.push(printer("core", "Core One"));
  await openPage(page);
  await expect(card(page, "Core One")).toBeVisible();
  await page.getByRole("textbox", { name: "Find a printer" }).fill("core");
  await expect(card(page, "Atlas")).toHaveCount(0);
  await expect(card(page, "Core One")).toBeVisible();
});

test("opening and leaving Timelapses repeatedly leaves nothing running", async ({ page }) => {
  await workshopApi(page, () => []);
  await page.route("**/api/printers/timelapses", (route) =>
    route.fulfill({ json: { printers: [{ id: "one", name: "Atlas", bambu: true, mode: "off" }], clips: [] } }),
  );
  await watchVisits(page);
  await page.goto("/printers/timelapses");
  await expectCleanVisits(page, () => expect(page.getByRole("link", { name: "Capture settings" })).toBeVisible());
});

async function servePlateCheck(page: Page) {
  const calibration = { name: "Atlas", revision: "first", area: null, references: [], trigger: null };
  const answer: { current: Calibration } = { current: { ...calibration, pre_print_enabled: false } };
  await workshopApi(page, () => []);
  await page.route("**/api/printers/atlas/plate-check", (route) => route.fulfill({ json: answer.current }));
  await watchVisits(page);
  await page.goto("/plate-check/atlas");
  return answer;
}

test("opening and leaving Plate check repeatedly leaves nothing running", async ({ page }) => {
  await servePlateCheck(page);
  await expectCleanVisits(page, () => expect(page.getByText("Atlas")).toBeVisible());
});

test("Plate check opened again shows a calibration changed elsewhere", async ({ page }) => {
  const answer = await servePlateCheck(page);
  await expect(page.getByText("Atlas")).toBeVisible();
  await leavePage(page);
  answer.current = { ...answer.current, name: "Renamed", revision: "second" };
  await openPage(page);
  await expect(page.getByText("Renamed")).toBeVisible();
});
