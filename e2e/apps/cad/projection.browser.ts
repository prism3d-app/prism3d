import { expect, type Locator, type Page, test } from "@playwright/test";
import { userSession } from "../session";

/** A 30 × 20 × 10 mm plate, and a second sketch open on the XY plane in the Project edges mode. */
async function startProjection(page: Page) {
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
  await rectangle.getByLabel("Height").press("Enter");
  await expect(rectangle).toBeHidden();
  await page.getByRole("button", { name: "Extrude", exact: true }).press("Enter");
  await page.getByRole("button", { name: /^Sketch 1/ }).press("Enter");
  const depth = page.getByRole("form", { name: "Extrude" }).getByLabel("Depth");
  await depth.fill("10 mm");
  await depth.press("Enter");
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
  await page.getByRole("button", { name: "Project edge", exact: true }).press("Enter");
  return { card: page.getByRole("form", { name: "Project edges" }), rectangle };
}

/** How far right the projected edge reaches, in millimetres. */
const reach = (linked: Locator) =>
  linked.locator("line").evaluate((line) => Math.max(Number(line.getAttribute("x1")), Number(line.getAttribute("x2"))));

test("an edge chosen from the list is saved with the sketch, survives undo, and follows the model", async ({
  page,
}, info) => {
  const { card, rectangle } = await startProjection(page);
  const sheet = page.locator(".cad-editor-sketch-sheet");
  const linked = sheet.locator('g[data-projection="linked"]');
  const edges = card.getByLabel("Model edge");
  await expect(edges).toBeFocused();
  // The four upright edges would be points on this plane, so they are not offered.
  await expect(edges.locator("option")).toHaveCount(8);
  await edges.selectOption({ label: "Front top edge, Body 1" });
  await expect(sheet.locator('g[data-projection="chosen"]')).toHaveCount(1);
  await card.getByRole("button", { name: "Project edge" }).press("Enter");
  await expect(linked).toHaveCount(1);
  await expect(edges.locator("option")).toHaveCount(7);
  await info.attach("A projected plate edge", { body: await page.screenshot(), contentType: "image/png" });
  await edges.press("Escape");
  await expect(card).toBeHidden();

  await rectangle.getByLabel("Width").fill("10");
  await rectangle.getByLabel("Height").fill("4");
  await expect(linked).toHaveCount(1);
  await rectangle.getByLabel("Height").press("Enter");
  await expect(rectangle).toBeHidden();
  const second = page.getByRole("button", { name: "Sketch 2", exact: true });
  await expect(second).toBeVisible();
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();

  const undo = page.getByRole("button", { name: "Undo" });
  const redo = page.getByRole("button", { name: "Redo" });
  await expect(undo).toBeEnabled();
  await undo.click();
  await expect(second).toHaveCount(0);
  await expect(redo).toBeEnabled();
  await redo.click();
  await expect(second).toBeVisible();

  // Widen the plate's own outline; the projection in the later sketch is drawn again from the wider edge.
  await page.getByRole("button", { name: "Sketch 1", exact: true }).press("Enter");
  await rectangle.getByLabel("Width").fill("40 mm");
  await rectangle.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await expect(rectangle).toBeHidden();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await second.press("Enter");
  await expect(linked).toHaveCount(1);
  await expect.poll(() => reach(linked)).toBe(40);
});

test("a click on the canvas projects the edge under it, and the projection can be removed", async ({ page }) => {
  const { card } = await startProjection(page);
  const sheet = page.locator(".cad-editor-sketch-sheet");
  const linked = sheet.locator('g[data-projection="linked"]');
  await expect(sheet.locator('g[data-projection="offered"], g[data-projection="chosen"]')).toHaveCount(8);
  const box = await sheet.boundingBox();
  if (!box) throw new Error("Missing the sketch canvas");
  const scale = Math.min(box.width / 120, box.height / 100);
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  // Open sheet, away from every edge.
  await page.mouse.click(x - 30 * scale, y + 30 * scale);
  await expect(linked).toHaveCount(0);
  // The back of the plate is 20 mm up the sheet.
  await page.mouse.click(x + 15 * scale, y - 20 * scale);
  await expect(linked).toHaveCount(1);
  await expect(card.getByRole("list", { name: "Projected edges" })).toContainText(/Back (top|bottom) edge, Body 1/);
  await card.getByRole("button", { name: "Remove projected edge 1" }).click();
  await expect(linked).toHaveCount(0);
  await expect(card.getByRole("list", { name: "Projected edges" })).toHaveCount(0);
  await card.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("form", { name: "Rectangle" })).toBeVisible();
});
