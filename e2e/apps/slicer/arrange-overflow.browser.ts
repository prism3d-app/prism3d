import { expect, type Page, test } from "@playwright/test";
import { userSession } from "../session";

function triangle(name: string, x: number, y: number, size: number) {
  return {
    name,
    mimeType: "model/stl",
    buffer: Buffer.from(
      `solid Part\nfacet normal 0 0 1\nouter loop\nvertex ${x} ${y} 0\nvertex ${x + size} ${y} 0\nvertex ${x} ${y + size} 0\nendloop\nendfacet\nendsolid`,
    ),
  };
}

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const choose = (page: Page) => button(page, "Choose another plate…");
const move = (page: Page) => page.getByRole("dialog", { name: "Move unplaced parts?" });
const plateParts = (page: Page, number: string) => page.getByRole("list", { name: `Parts on plate ${number}` });

async function open(page: Page, size = 200) {
  await userSession(page);
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles(triangle("Main.stl", 330, 20, size));
  await button(page, "Plates & parts").click();
  await expect(button(page, "Select Main.stl")).toBeEnabled();
}

async function add(page: Page, name: string, x: number, size = 120, y = 45) {
  await button(page, "Add part").click();
  await page
    .getByRole("dialog", { name: "Add part" })
    .getByLabel("Part file")
    .setInputFiles(triangle(name, x, y, size));
  await expect(button(page, `Select ${name}`)).toBeEnabled();
}

async function arrangeThree(page: Page) {
  await open(page);
  await add(page, "Second.stl", 550);
  await add(page, "Third.stl", 700);
  await button(page, "Arrange").click();
  await expect(page.getByRole("heading", { name: "2 parts unplaced on Plate 01" })).toBeVisible();
}

test("cancel keeps the arrangement and only the existing unlocked fitting plate is offered", async ({ page }) => {
  await open(page);
  await add(page, "Second.stl", 550);
  await add(page, "Third.stl", 700);
  await button(page, "Add plate").click();
  await button(page, "Plate 02 actions").click();
  await page.getByRole("menuitem", { name: "Lock", exact: true }).click();
  await button(page, "Add plate").click();
  await add(page, "Resident.stl", 0.5, 246, 1);
  await button(page, "Add plate").click();
  await button(page, "Plate 01").click();
  await expect(button(page, "Select Main.stl")).toBeEnabled();
  await button(page, "Arrange").click();
  await choose(page).click();
  await expect(move(page).getByRole("button", { name: "Move to Plate 04", exact: true })).toBeVisible();
  await expect(move(page).getByRole("button", { name: "Move to Plate 02", exact: true })).toHaveCount(0);
  await expect(move(page).getByRole("button", { name: "Move to Plate 03", exact: true })).toHaveCount(0);
  await move(page).getByRole("button", { name: "Cancel" }).click();
  await expect(choose(page)).toBeFocused();
  await expect(plateParts(page, "01").getByRole("listitem")).toHaveCount(3);
  await expect(button(page, "Plate 05")).toHaveCount(0);

  await choose(page).click();
  await move(page).getByRole("button", { name: "Move to Plate 04", exact: true }).click();
  await expect(page.getByRole("heading", { name: "2 parts moved to Plate 04" })).toBeVisible();
  await expect(plateParts(page, "04").getByRole("listitem")).toHaveCount(2);
  await button(page, "Plate 03").click();
  await expect(plateParts(page, "03").getByRole("listitem")).toHaveCount(1);
  await expect(button(page, "Select Resident.stl")).toBeVisible();
  await button(page, "Undo").click();
  await button(page, "Plate 01").click();
  await expect(plateParts(page, "01").getByRole("listitem")).toHaveCount(3);
  await expect(button(page, "Plate 04")).toBeVisible();
  await expect(button(page, "Undo")).toBeEnabled();
});

test("a new plate is allocated only on confirmation and Undo removes it", async ({ page }) => {
  await arrangeThree(page);
  await choose(page).click();
  const addPlate = move(page).getByRole("button", { name: "Add plate and move", exact: true });
  await expect(addPlate).toBeVisible();
  await expect(button(page, "Plate 02")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(move(page)).toHaveCount(0);
  await expect(choose(page)).toBeFocused();
  await choose(page).click();
  await addPlate.click();
  await expect(page.getByRole("heading", { name: "2 parts moved to Plate 02" })).toBeVisible();
  await expect(plateParts(page, "02").getByRole("listitem")).toHaveCount(2);
  await button(page, "Undo").click();
  await expect(button(page, "Plate 02")).toHaveCount(0);
  await expect(plateParts(page, "01").getByRole("listitem")).toHaveCount(3);
});

test("oversized parts cannot create even an empty reference plate", async ({ page }) => {
  await open(page, 300);
  await button(page, "Arrange").click();
  await choose(page).click();
  const noFit = page.getByRole("dialog", { name: "Couldn’t fit the parts on an empty plate" });
  await expect(noFit).toBeVisible();
  await expect(noFit.getByRole("button", { name: "Add plate and move" })).toHaveCount(0);
  await noFit.getByRole("button", { name: "Back" }).click();
  await expect(button(page, "Plate 02")).toHaveCount(0);
  await expect(button(page, "Undo")).toBeDisabled();
});
