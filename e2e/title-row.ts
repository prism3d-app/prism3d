import { expect, type Locator } from "@playwright/test";

/** Learn more sits on the card title's own row, to the right of the title and of `action` if the row has one. */
export async function expectLearnMoreEndsTitleRow(card: Locator, name: string, action?: string) {
  const title = await card.getByRole("heading", { name, exact: true }).boundingBox();
  const chip = await card.getByRole("button", { name: "Learn more" }).boundingBox();
  const before = action ? await card.getByRole("button", { name: action }).boundingBox() : title;
  if (!title || !chip || !before) throw new Error(`The ${name} card was not laid out`);
  expect(chip.x).toBeGreaterThan(before.x + before.width);
  expect(chip.y + chip.height / 2).toBeGreaterThan(title.y);
  expect(chip.y + chip.height / 2).toBeLessThan(title.y + title.height);
}
