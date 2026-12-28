import { expect, type Page, test } from "@playwright/test";
import { expectCleanVisits, watchVisits } from "../visits";

test.beforeEach(async ({ page }) => {
  await page.route("**/api/session/permissions", (route) => route.fulfill({ json: { role: "guest" } }));
});

const engineFile = /\.wasm$/;
const heading = (page: Page) => page.getByRole("heading", { level: 1, name: "CAD" });
const steps = (page: Page) => page.getByRole("complementary", { name: "Steps" });

async function startBlank(page: Page) {
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(steps(page)).toBeVisible();
}

/** The engine is ready, or it could not start. */
async function expectReady(page: Page) {
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await expect(page.getByRole("alert")).toHaveCount(0);
}

test("the engine is a file of its own that loads only once a design is opened", async ({ page, context }) => {
  const loaded: string[] = [];
  // A page does not report what its workers ask for.
  context.on("request", (request) => loaded.push(new URL(request.url()).pathname));
  await page.goto("/workspace/cad");
  await expect(page.getByRole("button", { name: "Blank design" })).toBeVisible();
  expect(loaded.filter((path) => engineFile.test(path) || path.includes("worker"))).toEqual([]);
  const engine = context.waitForEvent("response", (response) => engineFile.test(new URL(response.url()).pathname));
  await page.getByRole("button", { name: "Blank design" }).click();
  expect((await engine).ok()).toBe(true);
  await expectReady(page);
  await expect(page.getByText("0 bodies")).toBeVisible();
});

test("the worker keeps running in another section and stops when the design is closed", async ({ page }) => {
  await startBlank(page);
  await expectReady(page);
  expect(page.workers()).toHaveLength(1);
  await page.evaluate(() => window.isolatedVisit.leave());
  await expect(heading(page)).toHaveCount(0);
  expect(page.workers()).toHaveLength(1);
  await page.evaluate(() => window.isolatedVisit.open());
  await expect(steps(page)).toBeVisible();
  expect(page.workers()).toHaveLength(1);
  await page.getByRole("button", { name: "Open…" }).click();
  await expect(page.getByRole("button", { name: "Blank design" })).toBeVisible();
  await expect.poll(() => page.workers().length).toBe(0);
});

test("CAD says that it stopped when the engine cannot load, and Try again starts it", async ({ page, context }) => {
  await context.route(engineFile, (route) => route.abort());
  await startBlank(page);
  const alert = page.getByRole("alert");
  await expect(alert).toContainText("Your design is safe");
  await context.unroute(engineFile);
  await alert.getByRole("button", { name: "Try again" }).click();
  await expectReady(page);
});

for (const [width, height] of [
  [1140, 960],
  [956, 720],
] as const) {
  test(`the editor fills ${width} by ${height} without scrolling, and Shift+H gives the panel's space back`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await startBlank(page);
    const overflow = () =>
      page.evaluate(() => {
        const { scrollWidth, scrollHeight } = document.documentElement;
        return [scrollWidth - innerWidth, scrollHeight - innerHeight];
      });
    expect(await overflow()).toEqual([0, 0]);
    await page.keyboard.press("Shift+H");
    await expect(steps(page)).toHaveCount(0);
    await page.keyboard.press("Shift+H");
    await expect(steps(page)).toBeVisible();
  });
}

test("the keyboard starts a design and lands on its heading", async ({ page }) => {
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).press("Enter");
  await expect(steps(page)).toBeVisible();
  await expect(heading(page)).toBeFocused();
});

test("opening and leaving the start screen repeatedly leaves nothing running", { tag: "@chromium" }, async ({
  page,
}) => {
  await watchVisits(page);
  await page.goto("/workspace/cad");
  await expectCleanVisits(page, () => expect(page.getByRole("button", { name: "Blank design" })).toBeVisible());
});

test("opening and leaving an open design repeatedly leaves only the design running", { tag: "@chromium" }, async ({
  page,
}) => {
  await watchVisits(page);
  await startBlank(page);
  await expectReady(page);
  await expectCleanVisits(page, () => expect(steps(page)).toBeVisible());
  expect(page.workers()).toHaveLength(1);
});
