import { expect, type Page } from "@playwright/test";

const step = (page: Page) => page.getByRole("button", { name: "Revolve 1", exact: true });
const tool = (page: Page) => page.getByRole("button", { name: "Revolve", exact: true });
const angle = (page: Page) => page.getByRole("form", { name: "Revolve", exact: true }).getByLabel("Angle");
export const ready = (page: Page) =>
  expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");

export async function sketchRevolve(page: Page) {
  await page.getByRole("button", { name: "Blank design" }).click();
  await ready(page);
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
  await page.getByRole("button", { name: "Construction line", exact: true }).press("Enter");
  const line = page.getByRole("form", { name: "Construction line" });
  for (const [label, value] of [
    ["Start X", "-10"],
    ["Start Y", "-5"],
    ["End X", "-10"],
    ["End Y", "30"],
  ] as const)
    await line.getByLabel(label).fill(value);
  await line.getByLabel("End Y").press("Enter");
  await expect(page.locator("line[data-construction]")).toHaveCount(1);
  await line.getByRole("button", { name: "Done" }).press("Enter");
  const rectangle = page.getByRole("form", { name: "Rectangle" });
  await rectangle.getByLabel("Width").fill("22");
  await rectangle.getByLabel("Height").fill("14");
  await rectangle.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await ready(page);
}

export async function chooseRevolve(page: Page) {
  await tool(page).press("Enter");
  const profile = page.getByRole("button", { name: "Sketch 1 · Rectangle", exact: true });
  await expect(profile).toBeFocused();
  await profile.press("Enter");
  const axis = page.getByRole("button", { name: "Construction line 1", exact: true });
  await expect(axis).toBeFocused();
  await axis.press("Enter");
  await expect(angle(page)).toBeFocused();
}

/** Shared across the real installed hosts and the isolated CAD browser projects. */
export async function verifyRevolve(page: Page) {
  await page.goto("/workspace/cad");
  await sketchRevolve(page);
  await chooseRevolve(page);
  const form = page.getByRole("form", { name: "Revolve", exact: true });
  await expect(angle(page)).toHaveValue("90 deg");
  await expect(step(page)).toHaveCount(0);
  await angle(page).fill("0");
  await angle(page).press("Enter");
  await expect(form.getByRole("alert")).toContainText("greater than 0°");
  await expect(step(page)).toHaveCount(0);
  await angle(page).fill("120");
  await angle(page).press("Enter");
  await expect(step(page)).toBeVisible();
  await ready(page);
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
  await step(page).press("Enter");
  await expect(angle(page)).toHaveValue("120 deg");
  await angle(page).fill("270");
  await angle(page).press("Escape");
  await expect(form).toHaveCount(0);
  await expect(tool(page)).toBeFocused();
  await step(page).press("Enter");
  await expect(angle(page)).toHaveValue("120 deg");
  await angle(page).press("Escape");
  await page.getByRole("button", { name: "Undo", exact: true }).press("Enter");
  await ready(page);
  await expect(step(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sketch 1", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeEnabled();
}
