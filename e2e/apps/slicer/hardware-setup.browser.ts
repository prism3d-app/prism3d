import { expect, type Page, test } from "@playwright/test";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { userSession } from "../session";

const settings = (page: Page) => page.getByRole("region", { name: "Settings", exact: true });
const setting = (page: Page, name: string | RegExp) => settings(page).getByRole("button", { name });

async function choosePrinter(page: Page, search: string, name: RegExp) {
  await setting(page, /^Printer:/).press("Enter");
  const dialog = page.getByRole("dialog", { name: "Choose a printer" });
  const field = dialog.getByRole("searchbox", { name: "Search printers" });
  await expect(field).toBeFocused();
  await field.fill(search);
  await dialog.getByRole("button", { name }).press("Enter");
}

function positions(page: Page) {
  return page
    .locator("viewport-view")
    .evaluate((view: ViewportView) =>
      view.bodies
        .filter(({ geometry, id }) => !geometry.lines && !id.startsWith("area:"))
        .map(({ transform }) => transform?.[3] ?? [0, 0, 0]),
    );
}

test("manual hardware comes from the bundled catalog without an engine and never moves the parts", async ({ page }) => {
  await userSession(page);
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles({
    name: "Spacer.stl",
    mimeType: "model/stl",
    buffer: Buffer.from(
      "solid part\nfacet normal 0 0 1\nouter loop\nvertex 200 15 0\nvertex 210 15 0\nvertex 200 25 0\nendloop\nendfacet\nendsolid part",
    ),
  });
  await expect(page.getByRole("button", { name: "Select Spacer.stl" })).toBeEnabled();
  await expect.poll(() => positions(page)).toHaveLength(1);
  const original = await positions(page);
  await page.context().setOffline(true);
  await expect(setting(page, /^Build plate: Choose a printer first/)).toBeDisabled();

  await setting(page, /^Printer:/).press("Enter");
  const search = page.getByRole("dialog", { name: "Choose a printer" }).getByRole("searchbox");
  await search.fill("not in catalog");
  await expect(page.getByText("No printers match.")).toBeVisible();
  await search.press("Escape");
  await expect(setting(page, /^Printer: Choose a printer/)).toBeFocused();

  await choosePrinter(page, "u1", /Snapmaker U1/);
  await expect(setting(page, /^Printer: Snapmaker U1/)).toBeFocused();
  await setting(page, /^Build plate: Not chosen/).press("Enter");
  await page
    .getByRole("dialog", { name: "Build plate" })
    .getByRole("button", { name: /PEI Steel Plate \(Smooth/ })
    .press("Enter");
  await setting(page, /^Nozzle: Not chosen/).press("Enter");
  const nozzles = page.getByRole("dialog", { name: "Nozzle" });
  await nozzles.getByRole("button", { name: "0.4 mm", exact: true }).press("Enter");
  await nozzles.getByRole("button", { name: /Stainless Steel/i }).press("Enter");
  await expect(setting(page, /^Nozzle: 0.4 mm/)).toBeFocused();

  await choosePrinter(page, "a1 mini", /A1 mini/i);
  await expect(setting(page, /^Build plate: Not chosen/)).toBeEnabled();
  await expect(setting(page, /^Nozzle: Not chosen/)).toBeEnabled();
  await expect(page.locator("[data-volume-status]")).toContainText("Outside build volume");
  await expect.poll(() => positions(page)).toEqual(original);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(setting(page, /^Printer: Snapmaker U1/)).toBeEnabled();
  await expect(setting(page, /^Build plate: .*Smooth/)).toBeEnabled();
  await choosePrinter(page, "p1s", /P1S/);
  await expect(page.locator("[data-volume-status]")).toContainText("Printer fit is unknown");
  await expect.poll(() => positions(page)).toEqual(original);
});
