import { expect, test } from "@playwright/test";
import type * as Catalog from "../../../shared/web/src/hardware-catalog/catalog";
import { userSession } from "../session";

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

test("catalog filter chips wrap on a phone and can be used from the keyboard", async ({ page }) => {
  await userSession(page);
  await page.route("**/api/printers/parts", (route) => route.fulfill({ json: [] }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/printers/parts");
  await page.getByRole("button", { name: "Add part", exact: true }).press("Enter");
  await page.getByRole("button", { name: /^A part from the catalog/ }).press("Enter");

  const field = page.getByRole("searchbox", { name: "Search the catalog" });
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
