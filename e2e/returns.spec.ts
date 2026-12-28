import { expect, type Page, test } from "@playwright/test";
import { samePage } from "./same-page";
import { workspaceLink } from "./shell-navigation";
import { signIn } from "./sign-in";

const places = "/api/filament/places";
const inventory = "/filament/spools";

async function addShelf(page: Page, name: string) {
  const added = await page.request.post(places, { data: { kind: "shelf", name, columns: 2, rows: 12 } });
  expect(added.status()).toBe(201);
  const { code } = await added.json();
  return { code, path: `/filament/places/${code}` };
}

const scrollTop = (page: Page) => page.evaluate(() => window.scrollY);

test("Filament opens the same place at the same scroll position, and its start page when chosen again", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 320 });
  await signIn(page);
  const { path } = await addShelf(page, "Return shelf");
  await page.goto(path);
  const same = samePage(page);
  await expect(page.getByRole("heading", { level: 1, name: "Return shelf" })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 120));
  await expect.poll(() => scrollTop(page)).toBe(120);

  const sidebar = page.getByRole("complementary");
  const filament = sidebar.getByRole("link", { name: "Filament", exact: true });
  await sidebar.getByRole("link", { name: "Production", exact: true }).click();
  await expect(page).toHaveURL("/production");
  await expect(filament).toHaveAttribute("href", "/filament");
  await filament.click();
  await expect(page).toHaveURL(path);
  await expect(page.getByRole("heading", { level: 1, name: "Return shelf" })).toBeVisible();
  await expect.poll(() => scrollTop(page)).toBe(120);
  await filament.click();
  await expect(page).toHaveURL(inventory);
  expect(await scrollTop(page)).toBe(0);
  same();
});

test("the phone menu returns to a place and to the last article, and Settings opens at the top", async ({ page }) => {
  await signIn(page);
  const { path } = await addShelf(page, "Phone shelf");
  await page.goto(path);
  await page.setViewportSize({ width: 390, height: 844 });
  const same = samePage(page);
  const choose = async (name: string) => {
    await page.getByRole("button", { name: "Menu", exact: true }).click();
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name, exact: true }).click();
  };
  await choose("Help");
  await page.getByRole("main").getByRole("link", { name: "Find your way around Prism3D" }).click();
  await expect(page).toHaveURL("/help/help/workshop");
  await choose("Settings");
  await expect(page).toHaveURL("/settings");
  await page.getByRole("navigation", { name: "Settings categories" }).getByRole("link", { name: "Storage" }).click();
  await expect(page).toHaveURL(/category=storage/);
  await choose("Filament");
  await expect(page).toHaveURL(path);
  await expect(page.getByRole("heading", { level: 1, name: "Phone shelf" })).toBeVisible();
  await choose("Help");
  await expect(page).toHaveURL("/help/help/workshop");
  await choose("Settings");
  await expect(page).toHaveURL("/settings");
  same();
});

test("a place deleted meanwhile gives way to the start page, and a form is not opened again", async ({ page }) => {
  await signIn(page);
  const { code, path } = await addShelf(page, "Short-lived shelf");
  await page.goto(path);
  const same = samePage(page);
  await expect(page.getByRole("heading", { level: 1, name: "Short-lived shelf" })).toBeVisible();
  const sidebar = page.getByRole("complementary");
  const choose = (name: string) => sidebar.getByRole("link", { name, exact: true }).click();
  await choose("Production");
  expect((await page.request.delete(`${places}/${code}`)).status()).toBe(204);
  await choose("Filament");
  await expect(page).toHaveURL(inventory);
  await expect(page.getByRole("heading", { level: 1, name: "Filament" })).toBeVisible();

  await page.getByRole("link", { name: "Catalog", exact: true }).click();
  await expect(page).toHaveURL("/filament/catalog");
  const nav = sidebar.getByRole("navigation", { name: "Main" });
  await (await workspaceLink(nav, "Library")).click();
  await page.getByRole("main").getByRole("link", { name: "Add to Library" }).first().click();
  await expect(page).toHaveURL("/workspace/library/import");
  await choose("Filament");
  await expect(page).toHaveURL("/filament/catalog");
  await (await workspaceLink(nav, "Library")).click();
  await expect(page).toHaveURL("/workspace/library");
  same();
});

test("My Designs and Print uploads do not replace Library's section return or canonical link", async ({ page }) => {
  await signIn(page);
  const bookmark = "/workspace/library?from=bookmark";
  await page.goto(bookmark);
  const same = samePage(page);
  const sidebar = page.getByRole("complementary");
  const nav = sidebar.getByRole("navigation", { name: "Main" });
  const main = page.getByRole("main");
  await main.getByRole("link", { name: "My Designs", exact: true }).click();
  await expect(page).toHaveURL("/workspace/designs");
  await main.getByRole("link", { name: "Print uploads", exact: true }).click();
  await expect(page).toHaveURL("/workspace/uploads");

  await sidebar.getByRole("link", { name: "Help", exact: true }).click();
  const library = await workspaceLink(nav, "Library");
  await expect(library).toHaveAttribute("href", "/workspace/library");
  await library.click();
  await expect(page).toHaveURL(bookmark);
  await expect(library).toHaveAttribute("aria-current", "page");
  await library.click();
  await expect(page).toHaveURL("/workspace/library");
  same();
});
