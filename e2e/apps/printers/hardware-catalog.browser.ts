import { expect, type Page, test } from "@playwright/test";
import type * as Catalog from "../../../shared/web/src/hardware-catalog/catalog";
import { measure } from "../figma/measure";
import { userSession } from "../session";

async function openCatalog(page: Page) {
  await userSession(page);
  await page.route("**/api/printers/parts", (route) => route.fulfill({ json: [] }));
  await page.goto("/printers/parts");
  await page.getByRole("button", { name: "Add part", exact: true }).press("Enter");
  await page.getByRole("button", { name: /^A part from the catalog/ }).press("Enter");
  return page.getByRole("searchbox", { name: "Search the catalog", exact: true });
}

test("a Printers-only host can look up factory hardware without installing Slicer", async ({ page }) => {
  await userSession(page);
  await page.goto("/printers/parts");
  const result = await page.evaluate(async (specifier) => {
    const { catalogParts }: typeof Catalog = await import(specifier);
    const plate = catalogParts.factorySetup("snapmaker-u1")?.fittings.find(({ position }) => position === "bed");
    return plate ? catalogParts.get(plate.partId) : null;
  }, "@prism3d/shared/hardware-catalog");
  expect(result).toMatchObject({ id: "snapmaker-u1-textured-pei-plate", brandId: "snapmaker", kind: "plate" });
});

for (const width of [1280, 390]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`the catalog search fits its panel and shows focus in ${colorScheme} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      const field = await openCatalog(page);
      await expect(page.locator("html")).toHaveAttribute("data-color-scheme", colorScheme);
      await expect(field).toBeFocused();
      await expect(field).toHaveCSS("outline-style", "solid");
      expect(await measure(field, "input", "printers-parts")).toMatchObject({
        height: 42,
        radius: "10px",
        fill: "--bg",
        stroke: "--field",
        ring: "--accent",
        outline: "2px",
        offset: "2px",
      });
      const { input, label, panelWidth } = await field.evaluate((input: HTMLInputElement) => {
        const panel = input.closest("section");
        const labelText = input.labels?.item(0)?.firstChild;
        if (!panel || !labelText) throw new Error("Expected a labelled search field in its panel");
        const text = document.createRange();
        text.selectNode(labelText);
        const { paddingLeft, paddingRight } = getComputedStyle(panel);
        const fieldBox = input.getBoundingClientRect();
        const labelBox = text.getBoundingClientRect();
        return {
          input: { width: fieldBox.width, left: fieldBox.left, top: fieldBox.top },
          label: { left: labelBox.left, bottom: labelBox.bottom },
          panelWidth: panel.clientWidth - Number.parseFloat(paddingLeft) - Number.parseFloat(paddingRight),
        };
      });
      expect(input.width).toBeCloseTo(panelWidth, 0);
      expect(input.left).toBeCloseTo(label.left);
      expect(input.top).toBeGreaterThan(label.bottom);
    });
  }
}

test("catalog filter chips wrap on a phone and can be used from the keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const field = await openCatalog(page);
  await expect(field).toBeFocused();
  const kind = page.getByRole("group", { name: "Kind", exact: true });
  const brand = page.getByRole("group", { name: "Brand", exact: true });
  for (const group of [kind, brand]) {
    const chips = group.getByRole("button");
    const first = await chips.first().boundingBox();
    const last = await chips.last().boundingBox();
    if (!first || !last) throw new Error("Expected visible catalog filter chips");
    expect(last.y).toBeGreaterThan(first.y);
    expect(last.x + last.width).toBeLessThanOrEqual(390);
  }

  await page.keyboard.press("Tab");
  await expect(kind.getByRole("button", { name: "All", pressed: true })).toBeFocused();
  await page.keyboard.press("Tab");
  const nozzle = kind.getByRole("button", { name: "Nozzle" });
  await expect(nozzle).toBeFocused();
  await page.keyboard.press("Space");
  await expect(nozzle).toHaveAttribute("aria-pressed", "true");
  await expect(nozzle).toBeFocused();
  const e3d = brand.getByRole("button", { name: "E3D" });
  await e3d.press("Enter");
  await expect(e3d).toHaveAttribute("aria-pressed", "true");
  await field.fill("ObXidian Unicorn");
  await expect(page.getByRole("status")).toHaveText("1 part");
  await expect(page.getByRole("button", { name: /High Flow ObXidian Unicorn Nozzle/ })).toBeVisible();
  await field.fill("unlisted part 999");
  await expect(page.getByRole("status")).toContainText("0 parts");
  await expect(page.getByRole("status")).toContainText("No catalog parts match");
  await expect(page.getByRole("button", { name: /^It isn’t listed/ })).toBeVisible();
});
