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
