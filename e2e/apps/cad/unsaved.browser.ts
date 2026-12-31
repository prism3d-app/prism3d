import { expect, test } from "@playwright/test";
import { expectListedSize } from "../../cad-named-sizes";
import { changeAndClose, signIn, unsaved } from "./unsaved";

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
  await expectListedSize(page, "wall", "2 mm");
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
