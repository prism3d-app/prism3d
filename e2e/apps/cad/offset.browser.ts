import { expect, type Page, test } from "@playwright/test";
import { userSession } from "../session";

/** An unfinished 30 by 20 mm rectangle with its corner at the origin. */
async function drawRectangle(page: Page) {
  await userSession(page);
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
  const rectangle = page.getByRole("form", { name: "Rectangle" });
  await rectangle.getByLabel("Width").fill("30");
  await rectangle.getByLabel("Height").fill("20");
  return rectangle;
}

const steps = (page: Page) => page.getByRole("complementary", { name: "Steps" });

test("a rectangle is offset from the keyboard into a new sketch, shown first, and undone a step at a time", async ({
  page,
}, info) => {
  const rectangle = await drawRectangle(page);
  const sheet = page.locator(".cad-editor-sketch-sheet");
  const dashed = sheet.locator('g[data-projection="preview"] line');
  await page.getByRole("button", { name: "Offset", exact: true }).press("Enter");
  const card = page.getByRole("form", { name: "Offset" });
  const distance = card.getByLabel("Distance");
  const apply = card.getByRole("button", { name: "Apply offset" });
  await expect(distance).toBeFocused();
  await expect(apply).toBeDisabled();
  await distance.fill("12");
  await card.getByLabel("Side").selectOption({ label: "Inside" });
  await expect(card.getByRole("status")).toContainText("a segment would shrink to nothing");
  await expect(apply).toBeDisabled();
  await expect(dashed).toHaveCount(0);

  await distance.fill("2");
  await expect(dashed).toHaveCount(4);
  await expect(dashed.first()).toHaveAttribute("x2", "28");
  await card.getByLabel("Side").selectOption({ label: "Outside" });
  await expect(dashed.first()).toHaveAttribute("x2", "32");
  await expect(steps(page).getByRole("button", { name: "Sketch 1", exact: true })).toHaveCount(0);
  await info.attach("An offset shown before it is applied", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  await distance.press("Enter");
  await expect(card).toBeHidden();
  await expect(rectangle).toBeHidden();

  // The rectangle is saved as it was, and the offset is a sketch of its own.
  const offset = steps(page).getByRole("button", { name: "Sketch 2", exact: true });
  await expect(offset).toBeVisible();
  await offset.press("Enter");
  await expect(sheet.locator('[data-segment="front"]')).toHaveAttribute("x2", "32");
  await page.getByRole("button", { name: "Cancel sketch" }).click();
  const undo = page.getByRole("button", { name: "Undo" });
  await expect(undo).toBeEnabled();
  await undo.click();
  await expect(offset).toHaveCount(0);
  await expect(steps(page).getByRole("button", { name: "Sketch 1", exact: true })).toBeVisible();
});

test("a place picked on the canvas sets the distance and side, and the offset replaces the outline", async ({
  page,
}) => {
  const rectangle = await drawRectangle(page);
  const sheet = page.locator(".cad-editor-sketch-sheet");
  await page.getByRole("button", { name: "Offset", exact: true }).press("Enter");
  const card = page.getByRole("form", { name: "Offset" });
  // Inside the rectangle, nearest its front side.
  const front = await sheet.locator("rect.cad-editor-sketch-outline").boundingBox();
  if (!front) throw new Error("Missing the rectangle");
  await page.mouse.click(front.x + front.width / 2, front.y + front.height * 0.75);
  await expect(card.getByLabel("Side")).toHaveValue("Inside");
  // The place is a pixel on the canvas, so the distance is about 5 mm.
  await expect.poll(async () => Number.parseFloat(await card.getByLabel("Distance").inputValue())).toBeCloseTo(5, 0);
  await expect(sheet.locator('g[data-projection="preview"] line')).toHaveCount(4);

  await card.getByRole("button", { name: "Cancel offset" }).press("Enter");
  await expect(rectangle).toBeVisible();
  await expect(page.getByRole("button", { name: "Offset", exact: true })).toBeFocused();
  await page.getByRole("button", { name: "Offset", exact: true }).press("Enter");
  await card.getByLabel("Distance").fill("5");
  await card.getByLabel("Side").selectOption({ label: "Inside" });
  await card.getByLabel("Result").selectOption({ label: "Replace this outline" });
  await card.getByRole("button", { name: "Apply offset" }).press("Enter");
  await expect(card).toBeHidden();
  // The sketch is now a closed chain, 20 by 10 mm, and nothing has been saved.
  await expect(sheet.locator('[data-segment="front"]')).toHaveAttribute("x1", "5");
  await expect(sheet.locator('[data-segment="front"]')).toHaveAttribute("x2", "25");
  await expect(steps(page).getByRole("button", { name: "Sketch 1", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await expect(steps(page).getByRole("button", { name: "Sketch 1", exact: true })).toBeVisible();
});
