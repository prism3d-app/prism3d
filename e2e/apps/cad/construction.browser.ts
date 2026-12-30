import { expect, type Page, test } from "@playwright/test";
import { userSession } from "../session";

async function startSketch(page: Page) {
  await userSession(page);
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
  return page.getByRole("form", { name: "Construction line" });
}

const diagonal = [
  ["Start X", "-5"],
  ["Start Y", "-5"],
  ["End X", "30"],
  ["End Y", "22"],
] as const;

test("typed construction lines cross the outline, reopen for editing, and leave Extrude alone", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  const card = await startSketch(page);
  const sheet = page.getByRole("img", { name: "XY sketch canvas" });
  await page.getByRole("button", { name: "Construction line", exact: true }).press("Enter");
  await expect(card.getByLabel("Start X")).toBeFocused();
  await card.getByLabel("Start X").fill("12");
  await card.getByLabel("Start Y").fill("3");
  await card.getByLabel("End X").fill("12");
  await card.getByLabel("End Y").fill("3");
  await card.getByLabel("End Y").press("Enter");
  await expect(card.getByRole("alert")).toBeVisible();
  for (const [name, value] of diagonal) await card.getByLabel(name).fill(value);
  await expect(sheet.locator("line[data-preview]")).toHaveCount(1);
  await card.getByLabel("End Y").press("Enter");
  await expect(sheet.locator("line[data-construction]")).toHaveCount(1);
  await expect(card.getByLabel("Start X")).toHaveValue("");
  await card.getByRole("button", { name: "Done" }).press("Enter");

  const rectangle = page.getByRole("form", { name: "Rectangle" });
  await rectangle.getByLabel("Width").fill("24");
  await rectangle.getByLabel("Height").fill("16");
  await expect(sheet.locator("line[data-construction]")).toHaveCount(1);
  await info.attach("Construction line across a rectangle", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  await rectangle.getByLabel("Height").press("Enter");
  await expect(rectangle).toBeHidden();

  await page.getByRole("button", { name: "Sketch 1", exact: true }).press("Enter");
  await expect(sheet.locator('line[data-construction="construction_1"]')).toHaveCount(1);
  await page.getByRole("button", { name: "Construction line", exact: true }).press("Enter");
  await card.getByRole("button", { name: "Edit construction line 1" }).press("Enter");
  await expect(card.getByLabel("End X")).toHaveValue("30 mm");
  await card.getByLabel("End X").fill("24 mm");
  await card.getByRole("button", { name: "Update construction line" }).press("Enter");
  await card.getByLabel("Start X").press("Escape");
  await expect(card).toBeHidden();
  await expect(sheet.locator('line[data-construction="construction_1"]')).toHaveAttribute("x2", "24");
  await rectangle.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await expect(rectangle).toBeHidden();

  await page.getByRole("button", { name: "Extrude", exact: true }).press("Enter");
  await page.getByRole("button", { name: /^Sketch 1/ }).press("Enter");
  const depth = page.getByRole("form", { name: "Extrude" }).getByLabel("Depth");
  await depth.fill("5 mm");
  await depth.press("Enter");
  await expect(page.getByRole("button", { name: "Extrude 1", exact: true })).toBeVisible();
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
});

test("two pointer picks place a construction line, which stays when the tool changes and can be removed", async ({
  page,
}) => {
  const card = await startSketch(page);
  await page.getByRole("button", { name: "Construction line", exact: true }).click();
  const sheet = page.locator(".cad-editor-sketch-sheet");
  const box = await sheet.boundingBox();
  if (!box) throw new Error("Missing the sketch canvas");
  const scale = Math.min(box.width / 120, box.height / 100);
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.click(x - 20 * scale, y);
  await expect(card.getByLabel("Start X")).toHaveValue(/^-(19|20)(\.\d+)? mm$/);
  await page.mouse.move(x + 20 * scale, y - 10 * scale);
  await expect(sheet.locator("line[data-preview]")).toHaveCount(1);
  await page.mouse.click(x + 20 * scale, y - 10 * scale);
  await expect(sheet.locator("line[data-construction]")).toHaveCount(1);
  await card.getByRole("button", { name: "Done" }).click();

  const tools = page.getByRole("group", { name: "Draw tools" });
  await tools.getByRole("button", { name: "Circle", exact: true }).click();
  await expect(page.getByRole("form", { name: "Circle" })).toBeVisible();
  await expect(sheet.locator("line[data-construction]")).toHaveCount(1);

  await page.getByRole("button", { name: "Construction line", exact: true }).click();
  await card.getByRole("button", { name: "Edit construction line 1" }).click();
  await card.getByRole("button", { name: "Remove construction line" }).click();
  await expect(sheet.locator("line[data-construction]")).toHaveCount(0);
  await expect(card.getByRole("group", { name: "Edit construction lines" })).toHaveCount(0);
});
