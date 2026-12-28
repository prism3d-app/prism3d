import { expect, type Page, test } from "@playwright/test";
import { changeAndClose, signIn, unsaved } from "./unsaved";

const saveStatus = (page: Page) => page.locator("cad-editor > header").getByRole("status");

async function openUnsaved(page: Page) {
  await signIn(page, "maker", "/workspace/cad?projects=stand-in");
  await changeAndClose(page, "Cable guide");
  await page.getByRole("button", { name: "Open Cable guide" }).click();
  await expect(saveStatus(page)).toHaveText("Not saved yet");
}

for (const width of [1140, 956]) {
  test(`the keyboard saves an unsaved design, which is then no longer in this browser, at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 720 });
    await openUnsaved(page);
    const save = page.getByRole("button", { name: "Save", exact: true });
    await save.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Save design" });
    const name = dialog.getByRole("textbox", { name: "Design name" });
    await expect(name).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(save).toBeFocused();
    await save.press("Enter");
    await name.fill("Cable clip");
    await dialog.getByRole("button", { name: "Save to project" }).press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(saveStatus(page)).toHaveText("Saved to Library");
    await expect(page.getByText("Weather station / Revision 1", { exact: true })).toBeVisible();
    await expect(page).toHaveTitle(/^Cable clip · CAD/);
    await expect(page.getByRole("heading", { level: 1, name: "CAD" })).toBeFocused();
    await expect(save).toHaveCount(0);
    await page.getByRole("button", { name: "Open…" }).click();
    await expect(page.getByRole("button", { name: "Blank design" })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("button", { name: "Blank design" })).toBeVisible();
    await expect(unsaved(page)).toHaveCount(0);
  });
}

const inLibrary = {
  projectId: "station",
  projectTitle: "Weather station",
  fileId: "f1",
  revisionId: "r3",
  revision: 3,
  fileName: "Sensor case.cad",
};

for (const width of [1140, 956]) {
  test(`the keyboard resumes changes to a design in Library and saves them as a revision, at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 720 });
    await signIn(page, "maker", "/workspace/cad?projects=stand-in");
    await changeAndClose(page, "Sensor case", inLibrary);
    await expect(unsaved(page)).toContainText("Weather station / Revision 3");
    await page.reload();
    const question = page.getByRole("alertdialog", { name: "Resume your changes?" });
    await expect(question).toContainText("Sensor case.cad · Revision 3");
    await expect(question.getByRole("button", { name: "Resume editing" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(question).toHaveCount(0);
    await expect(unsaved(page)).toContainText("Sensor case");
    await page.reload();
    await question.getByRole("button", { name: "Resume editing" }).press("Enter");
    await expect(saveStatus(page)).toHaveText("Unsaved changes");
    const save = page.getByRole("button", { name: "Save revision" });
    await save.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Save design" });
    await expect(dialog).toContainText("Sensor case.cad from revision 3");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(save).toBeFocused();
    await save.press("Enter");
    await dialog.getByRole("button", { name: "Save it" }).press("Enter");
    await expect(page.getByText("Weather station / Revision 4", { exact: true })).toBeVisible();
    await expect(saveStatus(page)).toHaveText("Saved to Library");
    await expect(save).toBeDisabled();
    await expect(page.getByRole("heading", { level: 1, name: "CAD" })).toBeFocused();
    await page.reload();
    await expect(page.getByRole("button", { name: "Blank design" })).toBeVisible();
    await expect(unsaved(page)).toHaveCount(0);
    await expect(question).toHaveCount(0);
  });
}
