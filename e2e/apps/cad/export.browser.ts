import { buffer } from "node:stream/consumers";
import { expect, type Page, test } from "@playwright/test";
import { userSession } from "../session";

async function ready(page: Page) {
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
}

/** A 48 by 28 mm plate, 10 mm thick, made with the keyboard. */
async function plate(page: Page, address = "/workspace/cad") {
  await userSession(page);
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.goto(address);
  await page.getByRole("button", { name: "Blank design" }).click();
  await ready(page);
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
  await page.getByLabel("Width").fill("48");
  await page.getByLabel("Height").fill("28");
  await page.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await ready(page);
  await page.getByRole("button", { name: "Extrude", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Sketch 1 · Rectangle" }).press("Enter");
  const depth = page.getByLabel("Depth", { exact: true });
  await depth.fill("10 mm");
  await depth.press("Enter");
  await ready(page);
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
}

async function exporting(page: Page) {
  const more = page.getByRole("button", { name: "More", exact: true });
  await more.press("Enter");
  const item = page.getByRole("menuitem", { name: "Export… 3MF, STL or STEP" });
  await expect(item).toBeFocused();
  await item.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Export design" });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function downloaded(page: Page, dialog: ReturnType<Page["getByRole"]>) {
  const download = page.waitForEvent("download");
  const button = dialog.getByRole("button", { name: "Download" });
  await expect(button).toBeEnabled();
  await button.press("Enter");
  const file = await download;
  await expect(dialog).toHaveCount(0);
  return { name: file.suggestedFilename(), bytes: await buffer(await file.createReadStream()) };
}

test("the keyboard exports a body as 3MF, then as an STL in inches, and the next export starts on the format used last", async ({
  page,
}, info) => {
  await plate(page);
  const more = page.getByRole("button", { name: "More", exact: true });
  await more.press("Enter");
  await expect(page.getByRole("menu", { name: "File actions" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(more).toBeFocused();

  const dialog = await exporting(page);
  await expect(dialog.getByRole("button", { name: "3MF" })).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.getByRole("checkbox", { name: "All bodies" })).toBeChecked();
  await expect(dialog.getByLabel("Units")).toHaveValue("Millimeters (mm)");
  await expect(dialog.getByLabel("Mesh detail")).toHaveValue("Fine");
  await expect(dialog.getByText("Save the design to a project before exporting to Library.")).toBeVisible();
  // Nothing behind the dialog can be reached while it is open.
  expect(await dialog.evaluate((element) => element.matches(":modal"))).toBe(true);
  await info.attach("Export design, 3MF", { body: await page.screenshot(), contentType: "image/png" });
  const threeMf = await downloaded(page, dialog);
  expect(threeMf.name).toMatch(/\.3mf$/);
  // A 3MF file is a ZIP archive.
  expect(threeMf.bytes.subarray(0, 2).toString()).toBe("PK");

  const again = await exporting(page);
  await again.getByRole("button", { name: "STL" }).press("Enter");
  await again.getByLabel("Units").selectOption({ label: "Inches (in)" });
  await again.getByLabel("Mesh detail").selectOption({ label: "Coarse" });
  const stl = await downloaded(page, again);
  expect(stl.name).toMatch(/\.stl$/);
  // A plate has twelve triangles at any detail. Its far corner is 48 mm along X, which is 1.8898 in.
  expect(stl.bytes.readUInt32LE(80)).toBe(12);
  const coordinates = Array.from({ length: 12 * 9 }, (_, at) => {
    const triangle = Math.floor(at / 9);
    return stl.bytes.readFloatLE(84 + triangle * 50 + 12 + (at % 9) * 4);
  });
  const along = (axis: number) => coordinates.filter((_, at) => at % 3 === axis);
  const sides = [0, 1, 2].map((axis) => Math.max(...along(axis)) - Math.min(...along(axis)));
  expect(sides.map((side) => Number((side * 25.4).toFixed(3)))).toEqual([48, 28, 10]);

  const third = await exporting(page);
  await expect(third.getByRole("button", { name: "STL" })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(third).toHaveCount(0);
});

test("STEP has no mesh choices, needs a body, and holds one solid", async ({ page }, info) => {
  await plate(page);
  const dialog = await exporting(page);
  await dialog.getByRole("button", { name: "STEP" }).click();
  await expect(dialog.getByLabel("Units")).toHaveCount(0);
  await expect(dialog.getByLabel("Mesh detail")).toHaveCount(0);
  await info.attach("Export design, STEP", { body: await page.screenshot(), contentType: "image/png" });
  const all = dialog.getByRole("checkbox", { name: "All bodies" });
  await all.uncheck();
  await expect(dialog.getByRole("checkbox", { name: "Body 1" })).not.toBeChecked();
  await expect(dialog.getByRole("button", { name: "Download" })).toBeDisabled();
  await dialog.getByRole("checkbox", { name: "Body 1" }).check();
  await expect(all).toBeChecked();
  const step = await downloaded(page, dialog);
  expect(step.name).toMatch(/\.step$/);
  const text = step.bytes.toString();
  expect(text.startsWith("ISO-10303-21;")).toBe(true);
  expect(text.match(/MANIFOLD_SOLID_BREP\(/g)).toHaveLength(1);
});

test("the keyboard saves the export of a design in a project to that project", async ({ page }, info) => {
  await plate(page, "/workspace/cad?projects=stand-in");
  await page.getByRole("button", { name: "Save", exact: true }).press("Enter");
  const saving = page.getByRole("dialog", { name: "Save design" });
  await saving.getByRole("textbox", { name: "Design name" }).fill("Sensor case");
  await saving.getByRole("button", { name: "Save to project" }).press("Enter");
  await expect(saving).toHaveCount(0);

  const dialog = await exporting(page);
  await expect(dialog.getByText("Sensor case.cad · Weather station · Revision 1")).toBeVisible();
  await expect(dialog.getByText("Save the design to a project before exporting to Library.")).toHaveCount(0);
  const save = dialog.getByRole("button", { name: "Save to project" });
  await expect(dialog.getByRole("button")).toHaveText(["3MF", "STL", "STEP", "Download", "Save to project", "Cancel"]);
  await expect(save).toBeEnabled();
  await save.press("Enter");
  await expect(dialog.getByRole("status")).toHaveText("Saved Sensor case.3mf to Weather station as revision 1.");
  await expect(save).toBeEnabled();
  await info.attach("Export design, saved to project", { body: await page.screenshot(), contentType: "image/png" });

  // Another format is another file, so what was said about the last one goes.
  await dialog.getByRole("button", { name: "STEP" }).press("Enter");
  await expect(dialog.getByRole("status")).toHaveCount(0);
  await expect(save).toBeEnabled();
  await save.press("Enter");
  await expect(dialog.getByRole("status")).toHaveText("Saved Sensor case.step to Weather station as revision 1.");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});
