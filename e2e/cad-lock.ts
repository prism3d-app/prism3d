import { expect, type Page } from "@playwright/test";
import { cadPath } from "./cad-page";

async function openLid(page: Page, project: string) {
  await page.goto(cadPath);
  await page.getByRole("button", { name: "From Library" }).click();
  await page.getByRole("button", { name: project }).click();
  await page.getByRole("button", { name: /^Lid\.cad/ }).click();
  await expect(page.getByText(`${project} / Revision 1`, { exact: true })).toBeVisible();
}

const editing = (page: Page) => page.getByRole("status", { name: "Editing" });

/** Opens a design of that project in two tabs. The second can only read it until the first has finished. */
export async function keepsOneEditor(page: Page, project: string) {
  const held = page.waitForResponse((answer) => answer.request().method() === "PUT" && answer.url().includes("/lock/"));
  await openLid(page, project);
  expect((await held).status()).toBe(200);
  const other = await page.context().newPage();
  await openLid(other, project);
  await expect(editing(other)).toContainText("Read only · You’re editing Lid in another tab or on another device.");
  await expect(other.getByRole("button", { name: "Save revision" })).toHaveCount(0);
  const download = other.waitForEvent("download");
  await other.getByRole("link", { name: "Download" }).click();
  expect((await download).suggestedFilename()).toBe("Lid.cad");

  await page.getByRole("button", { name: "Open…" }).click();
  // It looks every 15 seconds.
  await expect(editing(other)).toContainText("You’ve finished editing elsewhere.", { timeout: 25_000 });
  await expect(editing(other)).toContainText("Nothing newer was saved.");
  await other.getByRole("button", { name: "Start editing" }).click();
  await expect(editing(other)).toHaveCount(0);
  await expect(other.getByRole("button", { name: "Save revision" })).toBeVisible();

  // A reload lets go of it and takes it back, so the person is not kept out by their own lock.
  await openLid(other, project);
  await expect(other.getByRole("button", { name: "Save revision" })).toBeVisible();
  await expect(editing(other)).toHaveCount(0);
  await openLid(page, project);
  await expect(editing(page)).toContainText("Read only");
  await other.close();
}
