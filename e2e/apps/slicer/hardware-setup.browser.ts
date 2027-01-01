import { expect, type Locator, type Page, test } from "@playwright/test";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { userSession } from "../session";

const settings = (page: Page) => page.getByRole("region", { name: "Setup", exact: true });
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

async function openSpacer(page: Page) {
  await userSession(page);
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles({
    name: "Spacer.stl",
    mimeType: "model/stl",
    buffer: Buffer.from(
      "solid part\nfacet normal 0 0 1\nouter loop\nvertex 200 15 0\nvertex 210 15 0\nvertex 200 25 0\nendloop\nendfacet\nendsolid part",
    ),
  });
  await expect(page.getByRole("button", { name: "Move", exact: true })).toBeEnabled();
  await expect.poll(() => positions(page)).toHaveLength(1);
}

async function expectRing(control: Locator, accent: string) {
  await expect(control).toBeFocused();
  await expect(control).toHaveCSS("outline-style", "solid");
  await expect(control).toHaveCSS("outline-color", accent);
  await expect(control).toHaveCSS("outline-width", "2px");
  await expect(control).toHaveCSS("outline-offset", "2px");
}

for (const colorScheme of ["light", "dark"] as const) {
  test(`printer search and wrapping brand chips keep keyboard focus in ${colorScheme}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme });
    await openSpacer(page);
    const opener = setting(page, /^Printer:/);
    await opener.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Choose a printer" });
    const search = dialog.getByRole("searchbox");
    const accent = colorScheme === "light" ? "rgb(46, 52, 64)" : "rgb(230, 233, 238)";
    await expectRing(search, accent);
    await dialog.screenshot({ path: info.outputPath("printers.png") });
    await expect(dialog).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByRole("button", { name: "Back" })).toBeInViewport({ ratio: 1 });
    await search.fill("mini");
    const brands = dialog.getByRole("group", { name: "Printer brand" });
    const all = brands.getByRole("button", { name: "All" });
    const bambu = brands.getByRole("button", { name: "Bambu Lab" });
    await search.press("Tab");
    await expectRing(all, accent);
    await expect(all).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Space");
    await expectRing(bambu, accent);
    await expect(bambu).toHaveAttribute("aria-pressed", "true");
    await expect(all).toHaveAttribute("aria-pressed", "false");
    await expect(dialog.getByRole("button", { name: /A1 mini/ })).toBeVisible();
    await expect(dialog.getByRole("button", { name: /Prusa MINI/ })).toHaveCount(0);
    await expect(brands).toBeInViewport({ ratio: 1 });
    expect(await brands.evaluate((row) => row.clientHeight)).toBeGreaterThan(
      await all.evaluate((chip) => chip.clientHeight),
    );
    await dialog.screenshot({ path: info.outputPath("filtered.png") });
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("status")).toBeVisible();
    await expect(dialog.getByRole("button", { name: /mini/i })).toHaveCount(0);
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    await expectRing(all, accent);
    await expect(dialog.getByRole("status")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: /Prusa MINI/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(opener).toBeFocused();
  });
}

test("the full printer list leaves padding above the name and below the dimensions", async ({ page }) => {
  await openSpacer(page);
  await setting(page, /^Printer:/).press("Enter");
  const mini = page.getByRole("dialog").getByRole("button", { name: /A1 mini/ });
  const row = await mini.boundingBox();
  const name = await mini.getByText("A1 mini", { exact: true }).boundingBox();
  const size = await mini.getByText("180 × 180 × 180 mm").boundingBox();
  if (!row || !name || !size) throw new Error("Missing printer row geometry");
  expect(name.y - row.y).toBeGreaterThanOrEqual(8);
  expect(row.y + row.height - size.y - size.height).toBeGreaterThanOrEqual(8);
});

test("manual hardware comes from the bundled catalog without an engine and never moves the parts", async ({ page }) => {
  await openSpacer(page);
  const original = await positions(page);
  await page.context().setOffline(true);
  await expect(setting(page, /^Build plate: Choose a printer first/)).toBeDisabled();

  await setting(page, /^Printer:/).press("Enter");
  const search = page.getByRole("dialog", { name: "Choose a printer" }).getByRole("searchbox");
  await search.fill("not in catalog");
  await expect(page.getByRole("dialog").getByRole("status")).toBeVisible();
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
