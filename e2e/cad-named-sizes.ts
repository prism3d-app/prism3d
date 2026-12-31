import { expect, type Page } from "@playwright/test";
import type { ViewportView } from "../shared/web/src/viewport/surface";
import { cadPath } from "./cad-page";

export const sizeCard = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
export const sizeRow = (card: ReturnType<typeof sizeCard>, name: string) =>
  card.getByRole("button", { name, exact: true });
export const sizeValue = (card: ReturnType<typeof sizeCard>) => card.getByLabel("Value or formula", { exact: true });
export const depthField = (page: Page) => page.getByLabel("Depth", { exact: true });
export const ready = (page: Page) =>
  expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");

export async function blankDesign(page: Page) {
  await page.goto(cadPath);
  await page.getByRole("button", { name: "Blank design" }).click();
  await ready(page);
}

export async function addLength(page: Page, name: string, value: string, description = "") {
  const sizes = sizeCard(page, "Sizes");
  const controls = (await sizes.isVisible()) ? sizes : page.getByRole("complementary", { name: "Steps" });
  await controls.getByRole("button", { name: "Add size", exact: true }).click();
  const add = sizeCard(page, "Add size");
  await add.getByLabel("Name", { exact: true }).fill(name);
  if (description) await add.getByLabel("Description (optional)", { exact: true }).fill(description);
  await add.getByLabel("Kind", { exact: true }).selectOption({ label: "Length" });
  await sizeValue(add).fill(value);
  await add.getByRole("button", { name: "Add size", exact: true }).click();
  await expect(sizeRow(sizes, name)).toBeVisible();
}

export async function showSizes(page: Page) {
  const sizes = sizeCard(page, "Sizes");
  if (!(await sizes.isVisible())) await page.getByRole("button", { name: "Manage sizes", exact: true }).click();
  await expect(sizes).toBeVisible();
  return sizes;
}

export async function expectListedSize(page: Page, name: string, value: string) {
  const sizes = await showSizes(page);
  await expect(sizes.getByText(`${name} · ${value}`, { exact: true })).toBeVisible();
}

export async function editSize(page: Page, name: string) {
  await sizeRow(await showSizes(page), name).click();
  const edit = sizeCard(page, "Edit size");
  await expect(edit.getByLabel("Name", { exact: true })).toHaveValue(name);
  return edit;
}

export async function extrudeRectangle(page: Page, number: number, x: string, depth: string) {
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
  const rectangle = page.getByRole("form", { name: "Rectangle", exact: true });
  await rectangle.getByLabel("Corner X", { exact: true }).fill(x);
  await rectangle.getByLabel("Width", { exact: true }).fill("22");
  await rectangle.getByLabel("Height", { exact: true }).fill("14");
  await rectangle.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await expect(page.getByRole("button", { name: `Sketch ${number}`, exact: true })).toBeVisible();
  await ready(page);
  await page.getByRole("button", { name: "Extrude", exact: true }).press("Enter");
  await page.getByRole("button", { name: `Sketch ${number} · Rectangle`, exact: true }).press("Enter");
  const field = depthField(page);
  await expect(field).toBeFocused();
  await field.fill(depth);
  await field.press("Enter");
  await expect(page.getByRole("button", { name: `Extrude ${number}`, exact: true })).toBeVisible();
  await ready(page);
}

/** Read the solid meshes presented to the shared viewport, excluding sketch outlines. */
export function expectSolidHeights(page: Page, heights: readonly number[]) {
  return expect
    .poll(() =>
      page.locator("viewport-view").evaluate((view: ViewportView) =>
        view.bodies
          .filter(({ geometry, translucent }) => !geometry.lines && !translucent)
          .map(({ geometry }) => {
            const z = geometry.points.filter((_, index) => index % 3 === 2);
            return Number((Math.max(...z) - Math.min(...z)).toFixed(4));
          })
          .sort((a, b) => a - b),
      ),
    )
    .toEqual(heights);
}

async function expectSavedFormulas(page: Page, name: string, value: string) {
  const edit = await editSize(page, name);
  await expect(sizeValue(edit)).toHaveValue(value);
  await expect(edit.getByLabel("Description (optional)", { exact: true })).toHaveValue("Case wall");
  await edit.getByRole("button", { name: "Cancel", exact: true }).click();
  const lip = await editSize(page, "lip");
  await expect(sizeValue(lip)).toHaveValue(`${name} + 2 mm`);
  await lip.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Extrude 1", exact: true }).press("Enter");
  await expect(depthField(page)).toHaveValue(name);
  await depthField(page).press("Escape");
  await expect(depthField(page)).toHaveCount(0);
}

/** Shared by the built CAD app and both real installed hosts. No provider or document fixture is used. */
export async function verifyNamedSizes(page: Page) {
  await blankDesign(page);
  await addLength(page, "wall", "8", "Case wall");
  await addLength(page, "lip", "wall + 2 mm");
  await extrudeRectangle(page, 1, "0", "wall");
  await extrudeRectangle(page, 2, "32", "lip * 2");
  await expectSolidHeights(page, [8, 20]);

  const edit = await editSize(page, "wall");
  await edit.getByLabel("Name", { exact: true }).fill("thickness");
  await sizeValue(edit).fill("0.5 in");
  await edit.getByRole("button", { name: "Apply changes", exact: true }).click();
  await expectSolidHeights(page, [12.7, 29.4]);
  await expectSavedFormulas(page, "thickness", "0.5 in");

  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expectSolidHeights(page, [8, 20]);
  await expectSavedFormulas(page, "wall", "8 mm");
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await expectSolidHeights(page, [12.7, 29.4]);
  await expectSavedFormulas(page, "thickness", "0.5 in");
}
