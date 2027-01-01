import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "@playwright/test";
import { signIn } from "./sign-in";
import { captureProductEditors, captureProductLibrary } from "./site.capture.editors";
import { prepareFilamentInvoice, prepareFilamentPlaces } from "./site.capture.filament";
import { captureLibraryLabel } from "./site.capture.label";
import { prepareMaintenanceCapture, preparePartsCapture } from "./site.capture.printers";
import { captureLinkedSpool, captureProduct } from "./site.capture.product";
import { captureRevisionMap } from "./site.capture.revisions";
import { captureDesktopThemes } from "./site.capture.theme";

// Seed stock before creating the label spool. Keep the fixed product clock in its own context.
test("capture the product page and Help from the packaged workshop", async ({ page, browser }, info) => {
  const output = info.project.outputDir;
  await test.step("Product and Printers Help", async () => {
    const product = await browser.newPage();
    try {
      await signIn(product);
      await mkdir(join(output, "product"), { recursive: true });
      await captureProduct(product, join(output, "product"));
      await test.step("Workshop printer and inventory", async () => {
        await captureLinkedSpool(product, join(output, "product"));
      });
    } finally {
      await product.close();
    }
  });
  await signIn(page);
  await test.step("Filament Help", async () => {
    const card = await captureLibraryLabel(page);
    await card.screenshot({ path: join(output, "library-label.png"), animations: "disabled" });
  });
  await test.step("Projects Help", async () => {
    const map = await captureRevisionMap(page);
    await map.screenshot({ path: join(output, "revision-map.png"), animations: "disabled" });
  });
  await test.step("CAD and Slicer product images", async () => {
    await captureProductEditors(page, join(output, "product"));
  });
  await test.step("Library project and revisions", async () => {
    await captureProductLibrary(page, join(output, "product"));
  });
  await test.step("Printers maintenance and parts", async () => {
    await page.setViewportSize({ width: 1066, height: 900 });
    const product = join(output, "product");
    await captureDesktopThemes(page, await prepareMaintenanceCapture(page), product, "maintenance");
    await captureDesktopThemes(page, await preparePartsCapture(page), product, "parts");
  });
  await test.step("Filament from purchase to shelf", async () => {
    const product = join(output, "product");
    await captureDesktopThemes(page, await prepareFilamentInvoice(page), product, "invoice");
    await captureDesktopThemes(page, await prepareFilamentPlaces(page), product, "places");
  });
});
