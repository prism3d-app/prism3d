import { join } from "node:path";
import { expect, type Page, type Route } from "@playwright/test";
import type { ProjectHistory } from "../apps/projects/web/src/project-files/file-api";
import { blankDesign, depthField, ready } from "./cad-named-sizes";
import { captureDesktopThemes } from "./site.capture.theme";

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

async function openSavedPlate(page: Page, editor: "cad" | "slicer") {
  await page.goto(`/workspace/${editor}`);
  await page.getByRole("button", { name: "From Library", exact: true }).click();
  const chooser = page.locator("projects-choose-file");
  await chooser.getByRole("button", { name: project, exact: true }).click();
  await chooser.getByRole("button", { name: /^Mounting plate\.cad Revision 1/ }).click();
}

async function arrangeMountingPlates(page: Page) {
  await openSavedPlate(page, "slicer");
  await expect(page.locator("slicer-page canvas")).toBeVisible();

  await page.getByRole("button", { name: /^Printer:/ }).click();
  const printers = page.getByRole("dialog", { name: "Choose a printer" });
  await printers.getByRole("searchbox").fill("A1 mini");
  await printers.getByRole("button", { name: /A1 mini/ }).click();

  await page.getByRole("button", { name: "Duplicate…", exact: true }).click();
  const copy = page.getByRole("dialog", { name: "Copy parts" });
  await copy.getByRole("spinbutton", { name: "Copies of each" }).fill("3");
  await copy.getByRole("button", { name: "Copy", exact: true }).click();
  await page.getByRole("button", { name: "Plates & parts" }).click();
  const parts = page.getByRole("list", { name: "Parts on plate 01" });
  await expect(parts.getByRole("listitem")).toHaveCount(4);
  await page.getByRole("button", { name: "Plates & parts" }).click();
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

async function savePreparedPlate(page: Page) {
  await page.getByRole("button", { name: "Save 3MF…", exact: true }).click();
  await page.getByRole("button", { name: "Save as 3MF", exact: true }).click();
  await expect(page.getByText("Saved to Library", { exact: true })).toBeVisible();
}

async function exportStepToProject(page: Page) {
  await ready(page);
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Export… 3MF, STL or STEP" }).click();
  const dialog = page.getByRole("dialog", { name: "Export design" });
  await dialog.getByRole("button", { name: "STEP", exact: true }).click();
  await dialog.getByRole("button", { name: "Save to project", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText(`Saved ${file}.step to ${project}`);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
}

async function saveSecondCadRevision(page: Page) {
  await page.getByRole("button", { name: "Step actions for Sketch 1", exact: true }).press("Enter");
  await page.getByRole("menuitem", { name: "Rename…" }).press("Enter");
  const name = page.getByRole("dialog", { name: "Rename step" }).getByLabel("Step name", { exact: true });
  await name.fill("Plate outline");
  await name.press("Enter");
  await page.getByRole("button", { name: "Save revision", exact: true }).click();
  await expect(page.getByText(`${project} / Revision 2`, { exact: true })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Saved to Library" })).toBeVisible();
}

async function showPlateHistory(page: Page) {
  const files = page.getByRole("region", { name: "Files", exact: true });
  const browser = files.getByRole("navigation", { name: "File browser" });
  for (const ext of ["cad", "step", "3mf"]) {
    await expect(browser.getByRole("button", { name: new RegExp(`${file}\\.${ext}`) })).toBeVisible();
  }
  const design = files.getByRole("group", { name: `${file}.cad, revision 1`, exact: true });
  await expect(files.getByRole("group", { name: `${file}.cad, revision 2`, exact: true })).toBeVisible();
  await expect(design.getByRole("group", { name: "Used in", exact: true })).toContainText(`${file}.3mf`);
  await browser.getByRole("button", { name: new RegExp(`${file}\\.cad`) }).click();
  await files.getByRole("button", { name: "Show all 2 revisions", exact: true }).click();
  await expect(files.getByRole("navigation", { name: `Revision map for ${file}.cad` })).toBeVisible();
  return files;
}

// Keep the real files and lineage. Only the synthetic saved times should not
// depend on when the disposable workshop happened to run.
async function fixedSavedTimes(route: Route) {
  if (route.request().method() !== "GET") return route.fallback();
  const response = await route.fetch();
  expect(response.status()).toBe(200);
  const history = (await response.json()) as ProjectHistory;
  for (const entry of history.files) {
    for (const [index, revision] of entry.revisions.entries()) {
      const minute = entry.file_name.endsWith(".cad") ? 2 + index * 6 : entry.file_name.endsWith(".3mf") ? 4 : 6;
      revision.saved_at = new Date(Date.UTC(2026, 11, 29, 15, minute)).toISOString();
    }
  }
  await route.fulfill({ response, json: history });
}

/** Continue the same design and plate shown in the editor captures. */
export async function captureProductLibrary(page: Page, output: string) {
  await savePreparedPlate(page);
  await openSavedPlate(page, "cad");
  await exportStepToProject(page);
  await saveSecondCadRevision(page);
  await page.goto("/workspace/library");
  const entry = page.getByRole("link", { name: project, exact: true });
  const href = await entry.getAttribute("href");
  if (!href?.startsWith("/workspace/library/projects/")) throw new Error("Expected the saved mounting plate project");
  const history = `**/api/projects/library/${href.split("/").at(-1)}/files`;
  await page.route(history, fixedSavedTimes);
  try {
    await entry.click();
    await captureDesktopThemes(page, await showPlateHistory(page), output, "library");
  } finally {
    await page.unroute(history, fixedSavedTimes);
  }
}
