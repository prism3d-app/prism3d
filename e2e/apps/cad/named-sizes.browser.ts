import { expect, type Page, test } from "@playwright/test";
import {
  addLength,
  blankDesign,
  depthField,
  editSize,
  expectSolidHeights,
  extrudeRectangle,
  ready,
  showSizes,
  sizeCard,
  sizeRow,
  sizeValue,
  verifyNamedSizes,
} from "../../cad-named-sizes";
import { userSession } from "../session";

test.beforeEach(async ({ page }) => {
  await userSession(page);
  await page.setViewportSize({ width: 1280, height: 800 });
});

test("one size edit renames the formulas and rebuilds both bodies; one Undo restores both", async ({ page }) => {
  await verifyNamedSizes(page);
});

test("size formulas distinguish a self-reference from the wrong kind and allow correction", async ({ page }, info) => {
  await blankDesign(page);
  await addLength(page, "wall", "8 mm");
  const edit = await editSize(page, "wall");
  const value = sizeValue(edit);
  const apply = edit.getByRole("button", { name: "Apply changes", exact: true });
  const alert = edit.getByRole("alert");
  const refuse = async (source: string) => {
    await value.fill(source);
    await apply.click();
    await expect(alert).toBeVisible();
    await expect(value).toHaveAttribute("aria-invalid", "true");
    await expect(value).toHaveValue(source);
  };
  await refuse("wall * 2");
  await info.attach("Named Size refusal at laptop width", { body: await page.screenshot(), contentType: "image/png" });
  const selfReference = (await alert.innerText()).trim();
  expect(selfReference.length).toBeGreaterThan(0);
  await refuse("45 deg");
  // The two failures need different guidance, but wording can change.
  await expect(alert).not.toHaveText(selfReference);
  expect((await alert.innerText()).trim().length).toBeGreaterThan(0);

  await value.fill("10 mm");
  await apply.click();
  await expect(sizeCard(page, "Sizes")).toBeVisible();
  await expect(sizeValue(await editSize(page, "wall"))).toHaveValue("10 mm");
});

test("moving a size changes its list position without changing dependent geometry", async ({ page }) => {
  await blankDesign(page);
  await addLength(page, "wall", "8 mm");
  await addLength(page, "lip", "wall + 2 mm");
  await extrudeRectangle(page, 1, "0", "lip");
  const sizes = await showSizes(page);
  const rows = sizes.getByRole("button", { name: /^(wall|lip)$/ });
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toHaveAccessibleName("wall");
  await (await editSize(page, "lip")).getByRole("button", { name: "Move up", exact: true }).click();
  await expect(rows.first()).toHaveAccessibleName("lip");
  await expect(rows.last()).toHaveAccessibleName("wall");
  await expectSolidHeights(page, [10]);
});

async function deleteWall(page: Page) {
  await (await editSize(page, "wall")).getByRole("button", { name: "Delete size", exact: true }).click();
}

async function releaseDepthUse(page: Page, refusal: ReturnType<typeof sizeCard>) {
  await refusal.getByRole("button", { name: "Open depth", exact: true }).click();
  const depth = depthField(page);
  await expect(depth).toBeFocused();
  await expect(depth).toHaveValue("wall * 2");
  await depth.fill("45 deg");
  await depth.press("Enter");
  await expect(depth).toHaveAttribute("aria-invalid", "true");
  await expect(depth).toHaveValue("45 deg");
  await expectSolidHeights(page, [16]);
  await depth.fill("0.5 in");
  await depth.press("Tab"); // A real blur saves the changed fixed depth.
  await expect(depth).toHaveCount(0);
  await ready(page);
  await expectSolidHeights(page, [12.7]);
  await page.getByRole("button", { name: "Extrude 1", exact: true }).press("Enter");
  await expect(depth).toHaveValue("0.5 in");
  await depth.press("Escape");
}

test("a used size lists its exact formulas and can be deleted only after both uses are replaced", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await blankDesign(page);
  await addLength(page, "wall", "8 mm");
  await addLength(page, "lip", "wall + 2 mm");
  await extrudeRectangle(page, 1, "0", "wall * 2");
  await expectSolidHeights(page, [16]);

  const refusal = sizeCard(page, "Can’t delete wall");
  const uses = refusal.getByRole("listitem");
  await deleteWall(page);
  await expect(uses).toHaveCount(2);
  await info.attach("Exact Named Size uses at desktop width", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  const step = uses.filter({ has: page.getByRole("button", { name: "Open depth", exact: true }) });
  await expect(step.getByText("Extrude 1 · Depth", { exact: true })).toBeVisible();
  await expect(step.getByText("wall * 2", { exact: true })).toBeVisible();
  const formula = uses.filter({ has: page.getByRole("button", { name: "Open formula", exact: true }) });
  await expect(formula.getByText("wall + 2 mm", { exact: true })).toBeVisible();
  await releaseDepthUse(page, refusal);

  await deleteWall(page);
  await expect(uses).toHaveCount(1);
  await refusal.getByRole("button", { name: "Open formula", exact: true }).click();
  const edit = sizeCard(page, "Edit size");
  await expect(edit.getByLabel("Name", { exact: true })).toHaveValue("lip");
  await expect(sizeValue(edit)).toBeFocused();
  await expect(sizeValue(edit)).toHaveValue("wall + 2 mm");
  await sizeValue(edit).fill("10 mm");
  await edit.getByRole("button", { name: "Apply changes", exact: true }).click();
  await expect(sizeCard(page, "Sizes")).toBeVisible();

  await deleteWall(page);
  const sizes = sizeCard(page, "Sizes");
  await expect(sizeRow(sizes, "lip")).toBeVisible();
  await expect(sizeRow(sizes, "wall")).toHaveCount(0);
  await expectSolidHeights(page, [12.7]);
});
