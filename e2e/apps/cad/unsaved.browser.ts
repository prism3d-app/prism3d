import { resolve } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import type * as Open from "../../../apps/cad/web/src/open/open-design";

const served = (file: string) => encodeURI(`/@fs${resolve(import.meta.dirname, file)}`);
const files = { handle: served("../../../apps/cad/web/src/open/open-design.ts"), worker: served("part.worker.ts") };

async function signIn(page: Page, profile: string) {
  await page.route("**/api/session/permissions", (route) =>
    route.fulfill({ json: { role: "member", profile, version: 1, printer_ids: null } }),
  );
  await page.goto("/workspace/cad");
  await expect(page.getByRole("button", { name: "Blank design" })).toBeVisible();
}

/** No tool can change a design yet, so this does what one will: it adds a size and closes the design at once. */
async function changeAndClose(page: Page, name: string) {
  await page.evaluate(
    async ({ handle, worker, name }) => {
      const { OpenDesign }: typeof Open = await import(handle);
      const design = new OpenDesign(
        name,
        { units: "mm", parameters: [], steps: [], bodies: [] },
        { profile: "maker" },
        () => new Worker(worker, { type: "module" }),
      );
      await design.opened;
      void design.run({ type: "parameter.add", name: "wall", kind: "length", value: "2 mm" });
      design.close();
    },
    { ...files, name },
  );
}

const unsaved = (page: Page) => page.getByRole("list", { name: "Not saved yet" });

test("a changed design is offered after a reload, opens as it was, and is only the maker's", async ({ page }) => {
  const sent: string[] = [];
  page.context().on("request", (request) => {
    if (request.method() !== "GET") sent.push(request.url());
  });
  await signIn(page, "maker");
  await expect(unsaved(page)).toHaveCount(0);
  await changeAndClose(page, "Cable guide");
  await expect(unsaved(page)).toContainText("Cable guide");
  await expect(unsaved(page)).toContainText("just now");
  await page.reload();
  await page.getByRole("button", { name: "Open Cable guide" }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "wall" })).toContainText("2 mm");
  await expect(page.getByText("Only in this browser", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Open…" }).click();
  await expect(unsaved(page).getByRole("listitem")).toHaveCount(1);
  await signIn(page, "someone-else");
  await expect(unsaved(page)).toHaveCount(0);
  expect(sent).toEqual([]);
});

for (const width of [1140, 956]) {
  test(`the keyboard cancels and then confirms discarding a design, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    await signIn(page, "maker");
    await changeAndClose(page, "Cable guide");
    const discard = page.getByRole("button", { name: "Discard Cable guide" });
    await discard.press("Enter");
    const prompt = page.getByRole("alertdialog", { name: "Discard Cable guide?" });
    await expect(prompt.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(prompt).toHaveCount(0);
    await expect(discard).toBeFocused();
    await discard.press("Enter");
    await prompt.getByRole("button", { name: "Discard", exact: true }).press("Enter");
    await expect(unsaved(page)).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Start a design" })).toBeFocused();
    await page.reload();
    await expect(page.getByRole("button", { name: "Blank design" })).toBeVisible();
    await expect(unsaved(page)).toHaveCount(0);
  });
}
