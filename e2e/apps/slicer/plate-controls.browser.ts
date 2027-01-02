import { expect, type Page, test } from "@playwright/test";
import { userSession } from "../session";
import { leavePage, openPage, watchVisits } from "../visits";

const original = `solid test
facet normal 0 0 1
outer loop
vertex 0 0 0
vertex 10 0 0
vertex 0 10 0
endloop
endfacet
endsolid test`;

const actions = (page: Page, number: string) => page.getByRole("button", { name: `Plate ${number} actions` });
const item = (page: Page, name: string) => page.getByRole("menuitem", { name, exact: true });
const show = (page: Page, number: string) => actions(page, number).press("Enter");
const row = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

test("keyboard plate editing preserves the open document across visits", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await userSession(page);
  await watchVisits(page);
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles({
    name: "Bracket.stl",
    mimeType: "model/stl",
    buffer: Buffer.from(original),
  });
  await row(page, "Plates & parts").press("Enter");
  await expect(row(page, "Plate 01")).toBeVisible();
  await expect(row(page, "Undo")).toBeDisabled();
  await show(page, "01");
  await expect(item(page, "Rename")).toBeFocused();
  await expect(item(page, "Delete")).toBeDisabled();
  await item(page, "Rename").press("Escape");
  await expect(actions(page, "01")).toBeFocused();
  await row(page, "Actions for Bracket.stl").press("Enter");
  await item(page, "Lock").press("Enter");
  await expect(row(page, "Select Bracket.stl")).toHaveAccessibleDescription("Locked");

  await row(page, "Add plate").press("Enter");
  await expect(actions(page, "02")).toBeFocused();
  await expect(row(page, "Plate 02")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("Empty plate", { exact: true })).toBeVisible();
  await show(page, "02");
  await item(page, "Rename").press("Enter");
  const name = page.getByLabel("Plate name");
  await expect(name).toBeFocused();
  await name.fill("Spare");
  await name.press("Enter");
  await expect(row(page, "Plate 02 Spare")).toBeVisible();
  await show(page, "02");
  await item(page, "Rename").press("ArrowDown");
  await expect(item(page, "Move up")).toBeFocused();
  await item(page, "Move up").press("Enter");
  await expect(row(page, "Plate 01 Spare")).toHaveAttribute("aria-pressed", "true");

  await show(page, "02");
  await item(page, "Delete").press("Enter");
  const confirm = page.getByRole("dialog", { name: "Delete Plate 02?" });
  await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  await expect(row(page, "Plate 02")).toBeVisible();
  await show(page, "02");
  await item(page, "Delete").click();
  await confirm.getByRole("button", { name: "Delete plate" }).press("Enter");
  await expect(row(page, "Plate 02")).toHaveCount(0);
  await row(page, "Undo").press("Enter");
  await expect(row(page, "Plate 02")).toBeVisible();
  await row(page, "Redo").press("Enter");
  await expect(row(page, "Plate 02")).toHaveCount(0);
  await row(page, "Undo").press("Enter");
  await leavePage(page);
  await openPage(page);
  await expect(row(page, "Plate 01 Spare")).toBeVisible();
  await expect(row(page, "Plate 02")).toBeVisible();
  const active = page.getByRole("combobox", { name: "Active plate" });
  await active.selectOption({ label: "Plate 02" });
  await expect(row(page, "Plate 02")).toHaveAttribute("aria-pressed", "true");
  await expect(row(page, "Select Bracket.stl")).toHaveAccessibleDescription("Locked");

  await show(page, "01");
  await item(page, "Delete empty plate").press("Enter");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(row(page, "Plate 01")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("list", { name: "Parts on plate 01" }).getByText("Bracket.stl")).toBeVisible();
});
