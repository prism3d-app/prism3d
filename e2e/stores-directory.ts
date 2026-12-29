import { expect, type Page } from "@playwright/test";

export const storesApi = "/api/settings/stores";
export const storesPage = "/settings?view=stores";

export function storesRegion(page: Page) {
  return page.getByRole("region", { name: "Stores" });
}

export async function openStores(page: Page) {
  await page.goto("/settings");
  await page.getByRole("link", { name: "Manage stores" }).click();
  await expect(page).toHaveURL(storesPage);
}

export async function addStore(page: Page, name: string, homepage: string) {
  await storesRegion(page).getByRole("button", { name: "Add store" }).click();
  const form = page.getByRole("region", { name: "Add store" });
  await form.getByLabel("Name", { exact: true }).fill(name);
  await form.getByLabel("Homepage (optional)").fill(homepage);
  await form.getByRole("button", { name: "Add store" }).click();
  await expect(storesRegion(page).getByRole("listitem", { name })).toBeVisible();
}

export async function manageStandaloneStores(page: Page, original: string, renamed: string) {
  const homepage = "https://shop.invalid/";
  await openStores(page);
  await addStore(page, original, homepage);
  await page.reload();
  const directory = storesRegion(page);
  await expect(directory.getByRole("listitem", { name: original }).getByRole("link")).toHaveAttribute("href", homepage);
  await directory.getByRole("button", { name: `Edit ${original}` }).click();
  const edit = page.getByRole("region", { name: "Edit store" });
  await edit.getByLabel("Name", { exact: true }).fill(renamed);
  await edit.getByRole("button", { name: "Save changes" }).click();
  await directory.getByRole("button", { name: `Edit ${renamed}` }).click();
  await edit.getByRole("button", { name: "Archive store" }).click();
  await page
    .getByRole("region", { name: `Archive ${renamed}?` })
    .getByRole("button", { name: "Archive store" })
    .click();
  await expect(page).toHaveURL(storesPage);
  await expect(directory.getByRole("listitem", { name: renamed })).toHaveCount(0);
  const response = await page.request.get(storesApi);
  expect(response.status()).toBe(200);
  expect(await response.json()).not.toContainEqual(expect.objectContaining({ name: renamed }));
}
