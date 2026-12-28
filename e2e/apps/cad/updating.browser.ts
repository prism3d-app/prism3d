import { expect, type Page, test } from "@playwright/test";
import type * as Open from "../../../apps/cad/web/src/open/open-design";
import { files, signIn } from "./unsaved";

/** No tool can change a design yet, so this puts one with slow steps in the editor and changes its size once. */
async function editSlowly(page: Page) {
  await signIn(page, "maker");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await page.evaluate(async ({ handle, worker }) => {
    const { OpenDesign }: typeof Open = await import(handle);
    const steps = Array.from({ length: 8 }, (_, at) => ({
      id: `s_${at + 1}`,
      type: at ? "slow" : "block",
      version: 1,
      name: `Block ${at + 1}`,
      enabled: true,
      madeBy: "person" as const,
      input: { size: at ? "size" : "10 mm" },
    }));
    const parameters = [{ id: "p_size", name: "size", kind: "length" as const, value: "20 mm", note: "" }];
    const design = new OpenDesign(
      "Sensor case",
      { units: "mm", parameters, steps, bodies: [] },
      {},
      () => new Worker(worker, { type: "module" }),
    );
    const editor = document.querySelector("cad-editor");
    if (!editor) throw new Error("The editor is not open");
    Object.assign(editor, { design });
    await design.opened;
    await design.run({ type: "parameter.change", parameter: "p_size", value: "30 mm" });
  }, files);
}

for (const [width, height] of [
  [1140, 960],
  [956, 720],
] as const) {
  test(`the keyboard stops a slow rebuild, updates it later and undoes a change, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await editSlowly(page);
    const update = page.getByLabel("Update", { exact: true });
    await expect(update).toContainText(/Updating, step [2-8] of 8/);
    await expect(page.getByText("30 mm")).toBeVisible();
    // The page answers while the engine is busy.
    await page.keyboard.press("Shift+H");
    await expect(page.getByRole("complementary", { name: "Steps" })).toHaveCount(0);
    await update.getByRole("button", { name: "Stop" }).press("Enter");
    await expect(update).toContainText("Out of date");
    const again = update.getByRole("button", { name: "Update" });
    await expect(again).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(update).toContainText(/Updating, step [2-8] of 8/);
    await update.getByRole("button", { name: "Undo" }).press("Enter");
    await page.keyboard.press("Shift+H");
    await expect(page.getByText("20 mm")).toBeVisible();
    await expect(update).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByText("8 bodies", { exact: true })).toBeVisible();
  });
}
