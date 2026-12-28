import { expect, type Page, test } from "@playwright/test";
import { changeAndClose, signIn, unsaved } from "./unsaved";

async function openUnsaved(page: Page) {
  await signIn(page, "maker", "/workspace/cad?projects=stand-in");
  await changeAndClose(page, "Cable guide");
  await page.getByRole("button", { name: "Open Cable guide" }).click();
  await expect(page.getByRole("status")).toHaveText("Not saved yet");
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
    await expect(page.getByRole("status")).toHaveText("Saved to Library");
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
