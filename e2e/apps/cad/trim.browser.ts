import { expect, type Page, test } from "@playwright/test";
import { userSession } from "../session";

const guides = [
  // Crosses the second line 6 mm up.
  ["0", "6", "30", "6"],
  // Stands 8 mm ahead of the chain's start.
  ["-8", "-5", "-8", "5"],
] as const;

/** A saved open chain from the origin, 18 mm across then 13 mm up, with two construction lines. */
async function drawChain(page: Page) {
  await userSession(page);
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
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
  await page.getByRole("button", { name: "Construction line", exact: true }).press("Enter");
  const guide = page.getByRole("form", { name: "Construction line" });
  for (const [startX, startY, endX, endY] of guides) {
    await guide.getByLabel("Start X").fill(startX);
    await guide.getByLabel("Start Y").fill(startY);
    await guide.getByLabel("End X").fill(endX);
    await guide.getByLabel("End Y").fill(endY);
    await guide.getByLabel("End Y").press("Enter");
  }
  await guide.getByRole("button", { name: "Done" }).press("Enter");
  await line.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await expect(line).toBeHidden();
  const step = page
    .getByRole("complementary", { name: "Steps" })
    .getByRole("button", { name: "Sketch 1", exact: true });
  await step.press("Enter");
  await expect(line).toBeVisible();
  return { line, step };
}

test("the end is trimmed from the list and the start extended from the canvas, then saved and undone", async ({
  page,
}, info) => {
  const { line, step } = await drawChain(page);
  const sheet = page.locator(".cad-editor-sketch-sheet");
  const wall = sheet.locator('[data-segment="line_2"]');
  const floor = sheet.locator('[data-segment="line_1"]');
  await page.getByRole("button", { name: "Trim or extend", exact: true }).press("Enter");
  const card = page.getByRole("form", { name: "Trim or extend" });
  const stops = card.getByLabel("Stop");
  await expect(stops).toBeFocused();
  await expect(stops.locator("option")).toHaveCount(2);
  await expect(sheet.locator("circle[data-stop]")).toHaveCount(2);
  await stops.selectOption({ label: "Trim the end at construction line 1 · X 18 mm, Y 6 mm" });
  // The part that would go is dashed, and the line is still its full length.
  await expect(sheet.locator("line[data-preview]")).toHaveCount(1);
  await expect(wall).toHaveAttribute("y2", "-13");
  await info.attach("A trim shown before it is made", { body: await page.screenshot(), contentType: "image/png" });
  await card.getByRole("button", { name: "Trim", exact: true }).press("Enter");
  await expect(wall).toHaveAttribute("y2", "-6");

  await expect(sheet.locator("circle[data-stop]")).toHaveCount(1);
  await sheet.locator("circle[data-stop]").click();
  await expect(stops).toHaveValue("Extend the start to construction line 2 · X -8 mm, Y 0 mm");
  await card.getByRole("button", { name: "Extend", exact: true }).click();
  await expect(floor).toHaveAttribute("x1", "-8");
  await expect(floor).toHaveAttribute("x2", "18");
  await expect(card.getByLabel("Stop")).toHaveCount(0);
  await card.getByRole("button", { name: "Done" }).press("Enter");
  await line.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await expect(line).toBeHidden();

  await step.press("Enter");
  await expect(wall).toHaveAttribute("y2", "-6");
  await expect(floor).toHaveAttribute("x1", "-8");
  await page.getByRole("button", { name: "Cancel sketch" }).click();
  await expect(line).toBeHidden();
  const undo = page.getByRole("button", { name: "Undo" });
  await expect(undo).toBeEnabled();
  await undo.click();
  await expect(page.getByRole("button", { name: "Redo" })).toBeEnabled();
  await step.press("Enter");
  await expect(wall).toHaveAttribute("y2", "-13");
  await expect(floor).toHaveAttribute("x1", "0");
});

test("a closed chain has no ends to trim, so the tool is not offered", async ({ page }) => {
  const { line } = await drawChain(page);
  await expect(page.getByRole("button", { name: "Trim or extend", exact: true })).toBeVisible();
  await line.getByRole("button", { name: "Close", exact: false }).first().press("Enter");
  await expect(page.getByRole("button", { name: "Trim or extend", exact: true })).toHaveCount(0);
});
