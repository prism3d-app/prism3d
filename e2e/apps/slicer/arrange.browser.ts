import { expect, type Page, test } from "@playwright/test";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { userSession } from "../session";

function mesh(name: string, x: number, y: number, width = 8) {
  return {
    name,
    mimeType: "model/stl",
    buffer: Buffer.from(
      `solid Part\nfacet normal 0 0 1\nouter loop\nvertex ${x} ${y} 0\nvertex ${x + width} ${y} 0\nvertex ${x} ${y + 6} 0\nendloop\nendfacet\nendsolid`,
    ),
  };
}

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const arrangement = (page: Page) => page.locator(".slicer-page-arrange-notice");

async function openPlate(page: Page) {
  await userSession(page);
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles(mesh("Main.stl", 80, 60));
  await expect(button(page, "Select Main.stl")).toBeEnabled();
}

async function add(page: Page, file: ReturnType<typeof mesh>) {
  await button(page, "Add part").click();
  await page.getByRole("dialog", { name: "Add part" }).getByLabel("Part file").setInputFiles(file);
  await expect(button(page, `Select ${file.name}`)).toBeEnabled();
}

function placements(page: Page) {
  return page
    .locator("viewport-view")
    .evaluate((view: ViewportView) =>
      view.bodies.filter(({ geometry }) => !geometry.lines).map(({ transform }) => transform?.[3] ?? [0, 0, 0]),
    );
}

async function lock(page: Page, menu: string) {
  await button(page, menu).press("Enter");
  await page.getByRole("menu", { name: menu }).getByRole("menuitem", { name: "Lock", exact: true }).press("Enter");
}

test("Arrange packs unlocked parts of the active plate as one edit and leaves an unplaced part where it was", async ({
  page,
}) => {
  await openPlate(page);
  await add(page, mesh("Spacer.stl", 120, 85));
  await add(page, mesh("Locked.stl", 25, 25));
  await add(page, mesh("Too wide.stl", 400, 40, 300));
  await lock(page, "Actions for Locked.stl");
  await expect.poll(() => placements(page)).toHaveLength(4);
  const before = await placements(page);
  await button(page, "Arrange").press("Enter");
  await expect(arrangement(page)).toContainText("1 part unplaced on Plate 01");
  await expect(arrangement(page)).toContainText("Too wide.stl stayed where it was");
  await expect(arrangement(page)).toContainText("Reference only");
  const after = [
    [-79.5, -59, 0],
    [-109.5, -84, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  await expect.poll(() => placements(page)).toEqual(after);
  await expect(button(page, "Plate 02")).toHaveCount(0);
  await button(page, "Undo").click();
  await expect.poll(() => placements(page)).toEqual(before);
  await expect(arrangement(page)).toHaveCount(0);
  await button(page, "Redo").click();
  await expect.poll(() => placements(page)).toEqual(after);
});

test("the compact Arrange chip changes only the selection and refuses a locked plate", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 900 });
  await openPlate(page);
  await add(page, mesh("Spacer.stl", 120, 85));
  await button(page, "Select Spacer.stl").click();
  await button(page, "Arrange").press("Enter");
  await expect(arrangement(page)).toContainText("1 part arranged on Plate 01");
  const after = [
    [0, 0, 0],
    [-119.5, -84, 0],
  ];
  await expect.poll(() => placements(page)).toEqual(after);
  await lock(page, "Plate 01 actions");
  await button(page, "Arrange").press("Enter");
  await expect(arrangement(page)).toContainText("This plate is locked for automatic changes.");
  expect(await placements(page)).toEqual(after);
});
