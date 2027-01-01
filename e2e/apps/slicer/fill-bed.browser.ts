import { expect, type Page, test } from "@playwright/test";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { userSession } from "../session";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const panel = (page: Page, name = "Fill the bed") => page.getByRole("region", { name, exact: true });
const plateMenu = (page: Page) => button(page, "Plate 01 actions");

async function open(page: Page, size = 120) {
  await userSession(page);
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles({
    name: "Fixture.stl",
    mimeType: "model/stl",
    buffer: Buffer.from(
      `solid test\nfacet normal 0 0 1\nouter loop\nvertex 0.5 1 0\nvertex ${size + 0.5} 1 0\nvertex 0.5 ${size + 1} 0\nendloop\nendfacet\nendsolid`,
    ),
  });
  await button(page, "Plates & parts").click();
  await expect(button(page, "Select Fixture.stl")).toBeEnabled();
}

async function menu(page: Page, name: string) {
  await plateMenu(page).press("Enter");
  await page
    .getByRole("menu", { name: "Plate 01 actions" })
    .getByRole("menuitem", { name, exact: true })
    .press("Enter");
}

function scene(page: Page) {
  return page.locator("viewport-view").evaluate((view: ViewportView) => ({
    placements: view.bodies
      .filter(({ geometry }) => !geometry.lines)
      .map(({ transform }) => transform?.[3] ?? [0, 0, 0]),
    ghosts: view.bodies.filter(({ translucent }) => translucent).length,
    dashed: view.bodies.some(({ id }) => id === "fill-draft:outlines"),
    firstGuide: Array.from(view.bodies.find(({ id }) => id === "area:outline")?.geometry.points.slice(3, 5) ?? []),
  }));
}

test("Fill previews and adds only the shown reference placements with one Undo", async ({ page }) => {
  await open(page);
  await button(page, "Select Fixture.stl").click();
  await menu(page, "Fill the bed…");
  const preview = panel(page);
  await expect(preview).toContainText("3 copies proposed");
  await expect(preview).toContainText("Reference only");
  await expect.poll(() => scene(page)).toMatchObject({ ghosts: 3, dashed: true, firstGuide: [0.5, 1] });
  const proposed = (await scene(page)).placements;
  await expect(page.getByRole("list", { name: "Parts on plate 01" }).getByRole("listitem")).toHaveCount(1);
  await expect(button(page, "Undo")).toBeDisabled();
  await preview.getByRole("button", { name: "Add 3 copies" }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(plateMenu(page)).toBeFocused();
  await expect.poll(() => scene(page)).toMatchObject({ ghosts: 0, dashed: false, placements: proposed });
  await expect(page.getByRole("list", { name: "Parts on plate 01" }).getByRole("listitem")).toHaveCount(4);
  await expect(button(page, "Plate 02")).toHaveCount(0);
  await button(page, "Undo").click();
  await expect.poll(() => scene(page)).toMatchObject({ placements: [[0, 0, 0]], ghosts: 0, dashed: false });
});

test("compact Fill requires a selection and Escape cancels the preview without an edit", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 920 });
  await open(page);
  await menu(page, "Fill the bed…");
  await expect(panel(page, "Select parts to fill the bed")).toBeVisible();
  await panel(page, "Select parts to fill the bed").getByRole("button", { name: "Back" }).click();
  await button(page, "Select Fixture.stl").click();
  await menu(page, "Fill the bed…");
  await expect(panel(page).getByRole("button", { name: "Add 3 copies" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
  await expect.poll(() => scene(page)).toMatchObject({ ghosts: 0, dashed: false });
  await expect(plateMenu(page)).toBeFocused();
  await expect(button(page, "Undo")).toBeDisabled();
});

test("full and locked plates cannot add copies", async ({ page }) => {
  await open(page, 260);
  await button(page, "Select Fixture.stl").click();
  await menu(page, "Fill the bed…");
  const noRoom = panel(page, "No room for another copy");
  await expect(noRoom).toBeVisible();
  await expect(noRoom.getByRole("button", { name: /Add/ })).toHaveCount(0);
  await noRoom.getByRole("button", { name: "Back" }).click();
  await menu(page, "Lock");
  await menu(page, "Fill the bed…");
  await expect(panel(page, "Cannot fill the bed")).toContainText("This plate is locked");
  await expect.poll(() => scene(page)).toMatchObject({ ghosts: 0, dashed: false });
});
