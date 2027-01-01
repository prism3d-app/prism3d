import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { blankDesign, depthField, ready } from "./cad-named-sizes";

const viewport = { width: 1440, height: 940 };
const project = "Bench fixtures";
const file = "Mounting plate";

async function sketch(page: Page) {
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
}

async function extrude(page: Page, profile: string) {
  await page.getByRole("button", { name: "Extrude", exact: true }).press("Enter");
  await page.getByRole("button", { name: profile, exact: true }).press("Enter");
}

async function applyDepth(page: Page, millimetres: string) {
  const depth = depthField(page);
  await depth.fill(millimetres);
  await depth.press("Enter");
  await ready(page);
}

async function cutHole(page: Page, index: number, x: string) {
  await sketch(page);
  await page.getByRole("button", { name: "Circle", exact: true }).press("Enter");
  await page.getByLabel("Center X").fill(x);
  await page.getByLabel("Center Y").fill("21");
  await page.getByLabel("Diameter").fill("12");
  await page.getByRole("button", { name: "Place circle" }).press("Enter");
  await page.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await ready(page);
  await extrude(page, `Sketch ${index} · Circle`);
  await page
    .getByRole("group", { name: "Extrusion result" })
    .getByRole("button", { name: "Cut", exact: true })
    .press("Enter");
  await page
    .getByRole("region", { name: "Choose the body to cut" })
    .getByRole("button", { name: "Body 1", exact: true })
    .press("Enter");
  await applyDepth(page, "12 mm");
  await expect(page.getByRole("button", { name: `Extrude ${index}`, exact: true })).toBeVisible();
}

async function makeMountingPlate(page: Page) {
  await blankDesign(page);
  await sketch(page);
  await page.getByLabel("Width").fill("70");
  await page.getByLabel("Height").fill("42");
  await page.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await ready(page);
  await extrude(page, "Sketch 1 · Rectangle");
  await applyDepth(page, "8 mm");
  await cutHole(page, 2, "15");
  await cutHole(page, 3, "55");

  await page.getByRole("button", { name: "Save", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Save design" });
  await dialog.getByRole("textbox", { name: "Design name" }).fill(file);
  await dialog.getByRole("button", { name: /^New project/ }).click();
  await dialog.getByRole("textbox", { name: "Project name" }).fill(project);
  await dialog.getByRole("button", { name: "Create and save" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved to Library" })).toBeVisible();
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
  // Frame the final solid rather than keeping the view from the last sketch.
  await page.getByRole("button", { name: "Fit", exact: true }).click();
  await page.mouse.move(2, 2);
}

async function arrangeMountingPlates(page: Page) {
  await page.goto("/workspace/slicer");
  await page.getByRole("button", { name: "From Library", exact: true }).click();
  const chooser = page.locator("projects-choose-file");
  await chooser.getByRole("button", { name: project, exact: true }).click();
  await chooser.getByRole("button", { name: /^Mounting plate\.cad Revision 1/ }).click();
  await expect(page.locator("slicer-page canvas")).toBeVisible();

  await page.getByRole("button", { name: /^Printer:/ }).click();
  const printers = page.getByRole("dialog", { name: "Choose a printer" });
  await printers.getByRole("searchbox").fill("A1 mini");
  await printers.getByRole("button", { name: /A1 mini/ }).click();

  await page.getByRole("button", { name: "Duplicate…", exact: true }).click();
  const copy = page.getByRole("dialog", { name: "Copy parts" });
  await copy.getByRole("spinbutton", { name: "Copies of each" }).fill("3");
  await copy.getByRole("button", { name: "Copy", exact: true }).click();
  const parts = page.getByRole("list", { name: "Parts on plate 01" });
  await expect(parts.getByRole("listitem")).toHaveCount(4);
  await page.getByRole("button", { name: "Arrange", exact: true }).click();
  await expect(page.getByRole("heading", { name: "4 parts arranged on Plate 01" })).toBeVisible();
  await expect(page.locator("[data-volume-status]")).toContainText("Parts fit");
}

async function captureEditor(page: Page, output: string, editor: "cad" | "slicer") {
  const content = page.locator(`${editor}-page`);
  await expect(content.locator("canvas")).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", colorScheme);
    await content.screenshot({ path: join(output, `${editor}-desk-${colorScheme}.png`), animations: "disabled" });
  }
}

export async function captureProductEditors(page: Page, output: string) {
  await page.setViewportSize(viewport);
  await makeMountingPlate(page);
  await captureEditor(page, output, "cad");
  await arrangeMountingPlates(page);
  await captureEditor(page, output, "slicer");
}
