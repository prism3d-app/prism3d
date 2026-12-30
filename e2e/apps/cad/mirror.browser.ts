import { expect, type Page, test } from "@playwright/test";
import { userSession } from "../session";

async function startSketch(page: Page) {
  await userSession(page);
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
}

const steps = (page: Page) => page.getByRole("complementary", { name: "Steps" });

test("a chain drawn from the origin is joined to its mirror image from the keyboard, saved and undone", async ({
  page,
}, info) => {
  await startSketch(page);
  await page.getByRole("group", { name: "Draw tools" }).getByRole("button", { name: "Line" }).press("Enter");
  const line = page.getByRole("form", { name: "Line", exact: true });
  await page.getByRole("application", { name: "XY sketch canvas" }).press("Enter");
  for (const [length, angle] of [
    ["18", "0"],
    ["13", "90"],
  ] as const) {
    await line.getByLabel("Length").fill(length);
    await line.getByLabel("Angle").fill(angle);
    await line.getByLabel("Angle").press("Enter");
  }
  const sheet = page.locator(".cad-editor-sketch-sheet");
  const dashed = sheet.locator('g[data-projection="preview"] line');
  await page.getByRole("button", { name: "Mirror", exact: true }).press("Enter");
  const card = page.getByRole("form", { name: "Mirror" });
  const mirror = card.getByLabel("Mirror line");
  await expect(mirror).toBeFocused();
  await expect(mirror.locator("option")).toHaveText(["X axis", "Y axis", "Segment 1", "Segment 2"]);
  await mirror.selectOption({ label: "Y axis" });
  await expect(dashed).toHaveCount(2);
  await expect(sheet.locator('g[data-projection="chosen"] line')).toHaveCount(1);
  await card.getByLabel("Result").selectOption({ label: "Join to this chain" });
  // The chain starts on the Y axis, so its image is drawn up to that start. Nothing has changed yet.
  await expect(dashed.first()).toHaveAttribute("x1", "-18");
  await expect(sheet.locator("line[data-segment]")).toHaveCount(2);
  await info.attach("A mirror image shown before it is applied", {
    body: await page.screenshot(),
    contentType: "image/png",
  });

  // Escape leaves the mirror tool and changes nothing.
  await mirror.press("Escape");
  await expect(card).toBeHidden();
  await expect(sheet.locator("line[data-segment]")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Mirror", exact: true })).toBeFocused();

  await page.getByRole("button", { name: "Mirror", exact: true }).press("Enter");
  await mirror.selectOption({ label: "Y axis" });
  await card.getByLabel("Result").selectOption({ label: "Join to this chain" });
  await card.getByRole("button", { name: "Apply mirror" }).press("Enter");
  await expect(card).toBeHidden();
  await expect(sheet.locator("line[data-segment]")).toHaveCount(4);
  await expect(sheet.locator('[data-segment="mirror_line_2"]')).toHaveAttribute("x1", "-18");
  await line.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await expect(line).toBeHidden();

  const step = steps(page).getByRole("button", { name: "Sketch 1", exact: true });
  await step.press("Enter");
  await expect(sheet.locator("line[data-segment]")).toHaveCount(4);
  await page.getByRole("button", { name: "Cancel sketch" }).click();
  const undo = page.getByRole("button", { name: "Undo" });
  await expect(undo).toBeEnabled();
  await undo.click();
  await expect(step).toHaveCount(0);
});

test("a rectangle is mirrored across a side picked on the canvas into a new sketch", async ({ page }) => {
  await startSketch(page);
  const rectangle = page.getByRole("form", { name: "Rectangle" });
  await rectangle.getByLabel("Width").fill("30");
  await rectangle.getByLabel("Height").fill("20");
  const sheet = page.getByRole("img", { name: "XY sketch canvas" });
  await page.getByRole("button", { name: "Mirror", exact: true }).press("Enter");
  const card = page.getByRole("form", { name: "Mirror" });
  await expect(card.getByLabel("Mirror line")).toHaveValue("X axis");
  // A closed outline has no ends to join.
  await expect(card.getByRole("option", { name: "Join to this chain" })).toBeDisabled();
  // Opening Mirror can change both the toolbar height and the area shown on the sheet.
  const outline = await sheet.locator("rect.cad-editor-sketch-outline").boundingBox();
  if (!outline) throw new Error("Missing the rectangle");
  await page.mouse.click(outline.x + outline.width - 1, outline.y + outline.height / 2);
  await expect(card.getByLabel("Mirror line")).toHaveValue("Segment 2");
  const dashed = sheet.locator('g[data-projection="preview"] line');
  await expect(dashed).toHaveCount(4);
  await expect(dashed.first()).toHaveAttribute("x1", "60");
  await card.getByRole("button", { name: "Apply mirror" }).click();
  await expect(card).toBeHidden();
  await expect(rectangle).toBeHidden();

  const image = steps(page).getByRole("button", { name: "Sketch 2", exact: true });
  await expect(image).toBeVisible();
  await image.press("Enter");
  await expect(sheet.locator('[data-segment="front"]')).toHaveAttribute("x1", "60");
  await page.getByRole("button", { name: "Cancel sketch" }).click();
  const undo = page.getByRole("button", { name: "Undo" });
  await expect(undo).toBeEnabled();
  await undo.click();
  await expect(image).toHaveCount(0);
  await expect(steps(page).getByRole("button", { name: "Sketch 1", exact: true })).toBeVisible();
});
