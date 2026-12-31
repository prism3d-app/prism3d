import { expect, type Page, type TestInfo } from "@playwright/test";
import {
  commandedSpeedPath,
  constantSpeedPath,
} from "../apps/slicer/web/src/toolpath/__tests__/commanded-speed-fixture";
import type { ViewportView } from "../shared/web/src/viewport/surface";
import { pathColors } from "./slicer-toolpath";

async function openToolpath(page: Page, text: string) {
  const opening = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "From this device", exact: true }).click();
  await (await opening).setFiles({ name: "Feed fixture.gcode", mimeType: "text/plain", buffer: Buffer.from(text) });
  const preview = page.getByRole("region", { name: "Toolpath preview" });
  const view = preview.locator("viewport-view");
  const canvas = view.locator("canvas");
  await expect(canvas).toBeVisible();
  const results = preview.getByRole("complementary", { name: "Results" });
  if (!(await results.count())) await preview.getByRole("button", { name: "Results", exact: true }).press("Enter");
  const speed = preview.getByRole("button", { name: "Speed", exact: true });
  const legend = results.getByRole("group", { name: "Speed" });
  return { preview, view, canvas, results, speed, legend };
}

async function variedSpeed(page: Page, info: TestInfo) {
  const { preview, view, canvas, results, speed, legend } = await openToolpath(page, commandedSpeedPath);
  const first = preview.getByRole("slider", { name: "First layer" });
  const last = preview.getByRole("slider", { name: "Last layer" });
  const move = preview.getByRole("slider", { name: "Deposited move" });
  const top = results.getByRole("checkbox", { name: "Top surface" });
  const travel = results.getByRole("checkbox", { name: "Travel" });
  await first.press("End");
  await move.press("Home");
  await top.press("Space");
  await travel.press("Space");
  await canvas.press("1");
  await view.getByRole("button", { name: "Fit", exact: true }).click();
  const before = await view.evaluateHandle((element: ViewportView) => ({
    element,
    camera: element.camera,
    bodies: element.bodies,
  }));
  await speed.press("Space");
  await expect(speed).toBeFocused();
  await expect(speed).toHaveAttribute("aria-pressed", "true");
  await expect(first).toHaveValue("2");
  await expect(last).toHaveValue("2");
  await expect(move).toHaveValue("1");
  await expect(top).not.toBeChecked();
  await expect(travel).not.toBeChecked();
  const labels = ["30 mm/s", "70 mm/s", "110–111 mm/s", "150 mm/s", "200 mm/s"];
  await expect(legend.getByRole("listitem")).toHaveText(labels);
  await expect.poll(async () => (await pathColors(canvas)).gold).toBeGreaterThan(10);
  const early = await pathColors(canvas);
  await move.press("ArrowRight");
  await expect(move).toHaveValue("2");
  await expect(legend.getByRole("listitem")).toHaveText(labels);
  await expect.poll(async () => (await pathColors(canvas)).orange).toBeGreaterThan(early.orange + 10);
  const capture = info.outputPath("slicer-commanded-speed.png");
  await page.screenshot({ path: capture });
  await info.attach("Commanded feed in Slicer", { path: capture, contentType: "image/png" });
  await preview.getByRole("button", { name: "Line type", exact: true }).press("Enter");
  await expect(legend).toHaveCount(0);
  await expect(move).toHaveValue("2");
  await expect(top).not.toBeChecked();
  await expect(travel).not.toBeChecked();
  expect(
    await before.evaluate(
      ({ element, camera, bodies }) =>
        element.camera === camera &&
        element.bodies.every(({ geometry }, index) => geometry === bodies[index]?.geometry),
    ),
  ).toBe(true);
  await before.dispose();
}

/** Check attributable feed through the device picker and actual WebGL in either installed shell. */
export async function previewDeviceSpeed(page: Page, info: TestInfo) {
  await variedSpeed(page, info);
  await page.getByRole("button", { name: "Open…", exact: true }).press("Enter");
  const { speed, legend, canvas, view } = await openToolpath(page, constantSpeedPath);
  await canvas.press("1");
  await view.getByRole("button", { name: "Fit", exact: true }).click();
  const before = await pathColors(canvas);
  await speed.press("Enter");
  await expect(speed).toHaveAttribute("aria-pressed", "true");
  await expect(legend.getByRole("listitem")).toHaveText(["42 mm/s"]);
  await expect.poll(async () => (await pathColors(canvas)).blue).toBeGreaterThan(before.blue + 10);
}
