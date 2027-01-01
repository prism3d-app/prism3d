import { expect, type Page, test } from "@playwright/test";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { userSession } from "../session";

const label = (page: Page) => page.locator("[data-build-plate-label]");
const button = (page: Page, name: RegExp) => page.getByRole("button", { name });

async function choosePrinter(page: Page, name: string) {
  await button(page, /^Printer:/).click();
  const choices = page.getByRole("dialog", { name: "Choose a printer" });
  await choices.getByRole("searchbox").fill(name);
  await choices.getByRole("button", { name: new RegExp(name, "i") }).click();
}

async function chooseSurface(page: Page, name: RegExp) {
  await button(page, /^Build plate:/).click();
  await page.getByRole("dialog", { name: "Build plate" }).getByRole("button", { name }).click();
}

function scene(page: Page) {
  return page.locator("viewport-view").evaluate((view: ViewportView) => ({
    outline: Array.from(view.bodies.find(({ id }) => id === "area:outline")?.geometry.points ?? []),
    texture: view.bodies.some(({ id }) => id === "area:texture"),
    axes: view.bodies
      .filter(({ id }) => id.startsWith("area:axis"))
      .map(({ geometry }) => Array.from(geometry.points.slice(0, 3))),
    camera: view.camera,
    part: view.bodies.find(({ id }) => !id.startsWith("area:"))?.transform,
  }));
}

test("the selected physical footprint controls the viewport; changing the surface leaves the camera and dimensions alone", async ({
  page,
}) => {
  await userSession(page);
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles({
    name: "Test.stl",
    mimeType: "model/stl",
    buffer: Buffer.from(
      "solid part\nfacet normal 0 0 1\nouter loop\nvertex 200 15 0\nvertex 210 15 0\nvertex 200 25 0\nendloop\nendfacet\nendsolid part",
    ),
  });
  await expect(label(page)).toHaveText("Preview grid");
  await choosePrinter(page, "Snapmaker U1");
  await expect(label(page)).toHaveText("Surface not known · 270 × 270 mm");
  await expect(page.locator("[data-volume-status]")).toContainText("Parts fit");
  const u1 = await scene(page);
  expect(Math.max(...u1.outline)).toBe(270);
  expect(u1.axes).toEqual([
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ]);
  expect(u1.texture).toBe(false);

  await chooseSurface(page, /PEI Steel Plate \(Textured/);
  await expect(label(page)).toContainText("270 × 270 mm");
  await expect.poll(async () => (await scene(page)).texture).toBe(true);
  await chooseSurface(page, /PEI Steel Plate \(Smooth/);
  await expect(label(page)).toContainText("Smooth");
  await expect.poll(async () => (await scene(page)).texture).toBe(false);
  expect(await scene(page)).toEqual(u1);

  await choosePrinter(page, "A1 mini");
  await expect(label(page)).toHaveText("Surface not known · 180 × 180 mm");
  await expect(page.locator("[data-volume-status]")).toContainText("Outside build volume");
  const mini = await scene(page);
  expect(Math.max(...mini.outline)).toBe(180);
  expect(mini.part).toEqual(u1.part);
  await choosePrinter(page, "P1S");
  await expect(label(page)).toContainText("Build volume unknown");
  await expect(page.locator("[data-volume-status]")).toContainText("Printer fit is unknown");
  expect((await scene(page)).axes).toEqual([]);
});
