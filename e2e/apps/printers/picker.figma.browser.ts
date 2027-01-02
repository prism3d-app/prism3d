import { expect, type Locator, test } from "@playwright/test";
import { prusaCoreOneL } from "../../printer-fixture";
import { measure } from "../figma/measure";
import { card, printer, snapmaker, workshopApi } from "./workshop-fixture";

async function bounds(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error("Expected visible picker content");
  return box;
}

async function checkOption(option: Locator, description: Locator) {
  const title = option.getByRole("strong");
  const name = await bounds(title);
  const detail = await bounds(description);
  expect(detail.y - (name.y + name.height)).toBe(2);
  expect(detail.x).toBe(name.x);
  expect(await measure(title, "name", "printers-editor")).toMatchObject({ text: "--type-body-strong", color: "--ink" });
  expect(await measure(description, "description", "printers-editor")).toMatchObject({
    text: "--type-secondary",
    color: "--muted",
  });
  return detail;
}

test("Add printer stacks the connection description below the printer type", async ({ page }) => {
  await workshopApi(page, () => []);
  await page.goto("/");
  await page.getByRole("button", { name: "Add printer" }).first().click();
  await expect(page.getByRole("combobox", { name: "Model" })).toBeVisible();
  const type = page.getByRole("combobox", { name: "Printer type" });
  await type.press("ArrowDown");
  const option = page.getByRole("option", { name: /Klipper/, selected: true });
  await checkOption(option, option.getByText(/Snapmaker/));
  await type.press("Escape");
  await expect(type).toBeFocused();
});

for (const width of [390, 1280]) {
  test(`one Prusa option leads to both connections and Back restores keyboard focus at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await workshopApi(page, () => [], { models: [snapmaker, prusaCoreOneL] });
    await page.goto("/");
    await page.getByRole("button", { name: "Add printer" }).first().click();
    await expect(page.getByRole("combobox", { name: "Model" })).toBeVisible();
    const type = page.getByRole("combobox", { name: "Printer type" });
    await type.click();
    const prusa = page.getByRole("option", { name: /^Prusa\b/ });
    await expect(prusa).toHaveCount(1);
    await prusa.click();
    await expect(page.getByRole("heading", { name: "Prusa", exact: true })).toBeFocused();
    await expect(page.getByRole("button", { name: "Prusa Connect" })).toBeEnabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByRole("button", { name: "Back" }).click();
    await expect(type).toBeFocused();
    await type.press("ArrowDown");
    await type.press("ArrowDown");
    await type.press("Enter");
    await page.getByRole("button", { name: "PrusaLink" }).click();
    await expect(type).toBeFocused();
    await expect(page.getByLabel("API key", { exact: true })).toHaveJSProperty("required", true);
  });
}

test("Edit printer wraps model details beside the picture and centers a name alone on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const model = {
    ...snapmaker,
    description: "Enclosed printer with four independent toolheads for multi-material prints",
  };
  const plain = { ...snapmaker, id: "generic", brand: null, name: "Generic Klipper", description: "" };
  await workshopApi(page, () => [printer("atlas", "Atlas", { model })], { models: [model, plain] });
  await page.goto("/");
  const atlas = card(page, "Atlas");
  await atlas.getByRole("button", { name: "Actions for Atlas" }).click();
  await atlas.getByRole("button", { name: "Edit printer" }).click();
  const picker = page.getByRole("combobox", { name: "Model" });
  await picker.click();
  const option = page.getByRole("option", { name: model.name, selected: true });
  const detail = await checkOption(option, option.getByText(model.description));
  await expect(option).toHaveAccessibleName(`${model.name} ${model.description}`);
  const row = await bounds(option);
  expect(detail.height).toBeGreaterThan(16);
  expect(detail.x - row.x).toBeGreaterThanOrEqual(40);
  expect(detail.x + detail.width).toBeLessThanOrEqual(row.x + row.width);

  const single = page.getByRole("option", { name: plain.name, exact: true });
  const name = single.getByRole("strong");
  expect(await measure(name, "name", "printers-editor")).toMatchObject({ text: "--type-body-strong", color: "--ink" });
  const title = await bounds(name);
  const line = await bounds(single);
  expect(title.y + title.height / 2).toBe(line.y + line.height / 2);
  await picker.press("ArrowDown");
  await picker.press("Enter");
  await expect(picker).toBeFocused();
  await expect(picker.getByText(plain.name)).toBeVisible();
});
