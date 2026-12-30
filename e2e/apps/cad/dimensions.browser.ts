import { expect, type Locator, type Page, type TestInfo, test } from "@playwright/test";
import type { CadEditor } from "../../../apps/cad/web/src/elements/editor/editor";
import { userSession } from "../session";
import { editorIn } from "./in-editor";

test.beforeEach(async ({ page }) => {
  await userSession(page);
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
});

async function sketch(page: Page) {
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
}

async function finishAndReopen(page: Page, drawing: Locator) {
  await drawing.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await expect(drawing).toBeHidden();
  await page.getByRole("button", { name: "Sketch 1", exact: true }).click();
}

async function typeSize(page: Page, field: Locator, size: string) {
  await expect(field).toBeFocused();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type(size);
}

async function pickRightEdge(page: Page, dimensions: Locator) {
  const geometry = dimensions.getByLabel("Geometry");
  await geometry.selectOption({ label: "Bottom edge" });
  await expect(dimensions.getByRole("button", { name: /^Edit width/ })).toBeEnabled();

  // Opening Dimension can move and rescale the sheet.
  const sheet = page.getByRole("img", { name: "XY sketch canvas" });
  const outline = sheet.locator("rect.cad-editor-sketch-outline");
  const box = await outline.boundingBox();
  if (!box) throw new Error("Missing the rectangle");
  await page.mouse.click(box.x + box.width - 1, box.y + box.height / 2);
  await expect(geometry.getByRole("option", { name: "Right edge", selected: true })).toHaveCount(1);
  return outline;
}

async function linkedWidth({ page }: { page: Page }, info: TestInfo) {
  // Parameter authoring has its own story. Seed this design with the public commands.
  await editorIn(page).evaluate(async ({ design }: CadEditor) => {
    if (!design) throw new Error("Missing design");
    await design.run({ type: "parameter.add", name: "span", kind: "length", value: "48 mm" });
    await design.run({ type: "parameter.add", name: "ratio", kind: "number", value: "1.5" });
  });
  await sketch(page);
  const rectangle = page.getByRole("form", { name: "Rectangle" });
  await rectangle.getByLabel("Width").fill("20");
  await rectangle.getByLabel("Height").fill("28");
  await page.getByRole("button", { name: "Dimension", exact: true }).press("Enter");
  const dimensions = page.getByRole("form", { name: "Dimensions" });
  await dimensions.getByRole("button", { name: /^Edit width/ }).press("Enter");
  await dimensions.getByRole("button", { name: "Link named size" }).press("Enter");
  const length = dimensions.getByRole("button", { name: "span · 48 mm" });
  await expect(length).toBeFocused();
  await expect(dimensions.getByRole("button", { name: "ratio · unitless" })).toBeDisabled();
  await info.attach("Named sizes", { body: await page.screenshot(), contentType: "image/png" });
  await page.keyboard.press("Enter");
  await expect(dimensions.getByLabel("Width")).toHaveValue("span");
  await page.keyboard.press("Enter");
  await finishAndReopen(page, rectangle);
  await expect(rectangle.getByLabel("Width")).toHaveValue("span");
  await expect(rectangle.getByLabel("Height")).toHaveValue("28 mm");
  await expect(page.getByRole("img", { name: "XY sketch canvas" }).getByText("span · 48 mm")).toBeVisible();
}

for (const viewport of [
  { width: 1360, height: 960 },
  { width: 1024, height: 720 },
]) {
  test.describe(`${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test("only a length can drive the width and the link survives reopening", linkedWidth);

    test("picking the right edge edits only height, with correction, reopen and undo", async ({ page }, info) => {
      await sketch(page);
      const rectangle = page.getByRole("form", { name: "Rectangle" });
      const width = rectangle.getByLabel("Width");
      const height = rectangle.getByLabel("Height");
      await width.pressSequentially("20 mm * 2");
      await height.pressSequentially("18 mm");
      // Save the original so Undo must restore its size rather than remove the sketch.
      await finishAndReopen(page, rectangle);
      const dimension = page.getByRole("button", { name: "Dimension", exact: true });
      await expect(dimension).toBeEnabled();
      await dimension.click();
      const dimensions = page.getByRole("form", { name: "Dimensions" });
      const outline = await pickRightEdge(page, dimensions);
      await dimensions.getByRole("button", { name: /^Edit height/ }).click();
      const value = dimensions.getByRole("textbox", { name: "Height" });
      await typeSize(page, value, "0");
      await page.keyboard.press("Enter");
      await expect(dimensions.getByRole("alert")).toBeVisible();
      await typeSize(page, value, "12 mm * 2");
      await expect(outline).toHaveAttribute("height", "24");
      await expect(outline).toHaveAttribute("width", "40");
      await info.attach("Corrected height preview", { body: await page.screenshot(), contentType: "image/png" });
      await page.keyboard.press("Enter");
      await expect(dimensions).toBeHidden();
      await expect(height).toHaveValue("12 mm * 2");
      await finishAndReopen(page, rectangle);
      await expect(height).toHaveValue("12 mm * 2");
      await expect(width).toHaveValue("20 mm * 2");
      await expect(outline).toHaveAttribute("height", "24");

      await height.press("Escape");
      await expect(rectangle).toBeHidden();
      await page.getByRole("button", { name: "Undo", exact: true }).click();
      await expect(page.getByRole("button", { name: "Redo", exact: true })).toBeEnabled();
      await page.getByRole("button", { name: "Sketch 1", exact: true }).click();
      await expect(height).toHaveValue("18 mm");
      await expect(width).toHaveValue("20 mm * 2");
      await expect(outline).toHaveAttribute("height", "18");
    });

    test("the keyboard can cancel a diameter preview and set a different diameter", async ({ page }, info) => {
      await sketch(page);
      await page.getByRole("button", { name: "Circle", exact: true }).press("Enter");
      const circle = page.getByRole("form", { name: "Circle" });
      await typeSize(page, circle.getByLabel("Diameter"), "20 mm");
      await page.keyboard.press("Enter");
      await expect(circle.getByRole("button", { name: "Finish sketch" })).toBeEnabled();
      const dimension = page.getByRole("button", { name: "Dimension", exact: true });
      const dimensions = page.getByRole("form", { name: "Dimensions" });
      const geometry = dimensions.getByLabel("Geometry");
      const value = dimensions.getByRole("textbox", { name: "Diameter" });
      const outline = page.getByRole("img", { name: "XY sketch canvas" }).locator("circle.cad-editor-sketch-outline");
      const editDiameter = async () => {
        await expect(dimension).toBeEnabled();
        await dimension.press("Enter");
        await geometry.pressSequentially("ci");
        await expect(geometry.getByRole("option", { name: "Circle", selected: true })).toHaveCount(1);
        await dimensions.getByRole("button", { name: /^Edit diameter/ }).press("Enter");
      };

      await editDiameter();
      await typeSize(page, value, "32 mm");
      await expect(outline).toHaveAttribute("r", "16");
      await page.keyboard.press("Escape");
      await expect(value).toBeHidden();
      await expect(geometry).toBeVisible();
      await expect(outline).toHaveAttribute("r", "10");
      await page.keyboard.press("Escape");
      await expect(circle.getByLabel("Diameter")).toHaveValue("20 mm");

      await editDiameter();
      await typeSize(page, value, "26 mm");
      await expect(outline).toHaveAttribute("r", "13");
      await info.attach("Circle diameter preview", { body: await page.screenshot(), contentType: "image/png" });
      await dimensions.getByRole("button", { name: "Set dimension" }).press("Enter");
      await expect(dimensions).toBeHidden();
      await expect(circle.getByLabel("Diameter")).toHaveValue("26 mm");
      await finishAndReopen(page, circle);
      await expect(circle.getByLabel("Diameter")).toHaveValue("26 mm");
      await expect(outline).toHaveAttribute("r", "13");
    });
  });
}
