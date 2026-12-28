import { expect, type Page, test } from "@playwright/test";
import { importClip, originalLink } from "./projects-owner-files";
import { samePage } from "./same-page";
import { expandWorkspace, groupLink, workspaceLink } from "./shell-navigation";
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

test("sign-in preserves a local encoded query but never forwards a bookmark fragment", async ({ page }) => {
  const bookmark = "/workspace/library?from=blue%20shelf";
  await page.goto(`${bookmark}#private-fragment`);
  const provider = page.getByRole("link", { name: "Continue with Sandbox" });
  const destination = await provider.evaluate((link: HTMLAnchorElement) => new URL(link.href).searchParams.get("next"));
  expect(destination).toBe(bookmark);
  await provider.click();
  await expect(page).toHaveURL(bookmark);
  await expect(page.getByRole("heading", { name: "Library", level: 1, exact: true })).toBeVisible();
});

test("Places opens the same place at the same scroll position, and its start page when chosen again", async ({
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

  const nav = page.getByRole("navigation", { name: "Main" });
  await (await groupLink(nav, "Printers", "Print queue")).click();
  await expect(page).toHaveURL("/printers/queue");
  const placesLink = await groupLink(nav, "Filament", "Places");
  await expect(placesLink).toHaveAttribute("href", "/filament/places");
  await placesLink.click();
  await expect(page).toHaveURL(path);
  await expect(page.getByRole("heading", { level: 1, name: "Return shelf" })).toBeVisible();
  await expect.poll(() => scrollTop(page)).toBe(120);
  await placesLink.click();
  await expect(page).toHaveURL("/filament/places");
  expect(await scrollTop(page)).toBe(0);
  same();
});

test("My spools returns to its spool and scroll position, and the list keeps its own filters", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 320 });
  await signIn(page);
  const added = await page.request.post("/api/filament/spools", {
    data: {
      custom: {
        from: null,
        values: { brand: "Acme", "filament.name": "Matte", "filament.material": "PLA", "color.name": "Return moss" },
      },
      starting_weight_grams: 1000,
      bought_as: "spool",
      size: { weight: 1000, diameter: 1.75, refill: false },
    },
  });
  expect(added.status()).toBe(201);
  const {
    spools: [{ code }],
  } = await added.json();
  await page.goto(inventory);
  const same = samePage(page);
  const main = page.getByRole("main");
  const nav = page.getByRole("navigation", { name: "Main" });
  const search = main.getByRole("searchbox", { name: "Find a spool" });
  await search.fill(code);
  await expect(page).toHaveURL(`${inventory}?q=${code}`);
  const spool = `${inventory}/${code}`;
  await main.locator(`a[href="${spool}"]`).click();
  const title = main.getByRole("heading", { name: "Return moss", level: 1 });
  await expect(title).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 120));
  await expect.poll(() => scrollTop(page)).toBe(120);

  await (await groupLink(nav, "Filament", "Places")).click();
  await expect(page).toHaveURL("/filament/places");
  await page.goBack();
  await expect(page).toHaveURL(spool);
  await expect(title).toBeVisible();
  await expect.poll(() => scrollTop(page)).toBe(120);
  await page.goForward();
  await expect(page).toHaveURL("/filament/places");
  await (await groupLink(nav, "Filament", "My spools")).click();
  await expect(page).toHaveURL(spool);
  await expect(title).toBeVisible();
  await expect.poll(() => scrollTop(page)).toBe(120);
  await main.getByRole("link", { name: "← My spools" }).click();
  await expect(page).toHaveURL(`${inventory}?q=${code}`);
  await expect(search).toHaveValue(code);
  await expect(nav.getByRole("link", { name: "My spools", exact: true })).toHaveAttribute("aria-current", "page");
  same();
});

test("the phone menu returns to a place and to the last article, and Settings opens at the top", async ({ page }) => {
  await signIn(page);
  const { path } = await addShelf(page, "Phone shelf");
  await page.goto(path);
  await page.setViewportSize({ width: 390, height: 844 });
  const same = samePage(page);
  const choose = async (name: "Help" | "Settings" | "Places") => {
    await page.getByRole("button", { name: "Menu", exact: true }).click();
    const nav = page.getByRole("navigation", { name: "Main" });
    const link =
      name === "Places" ? await groupLink(nav, "Filament", name) : nav.getByRole("link", { name, exact: true });
    await link.click();
  };
  await choose("Help");
  await page.getByRole("main").getByRole("link", { name: "Find your way around Prism3D" }).click();
  await expect(page).toHaveURL("/help/help/workshop");
  await choose("Settings");
  await expect(page).toHaveURL("/settings");
  await page.getByRole("navigation", { name: "Settings categories" }).getByRole("link", { name: "Storage" }).click();
  await expect(page).toHaveURL(/category=storage/);
  await choose("Places");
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
  const nav = page.getByRole("navigation", { name: "Main" });
  await (await groupLink(nav, "Printers", "Print queue")).click();
  expect((await page.request.delete(`${places}/${code}`)).status()).toBe(204);
  await (await groupLink(nav, "Filament", "Places")).click();
  await expect(page).toHaveURL("/filament/places");
  await expect(page.getByRole("heading", { level: 1, name: "Places" })).toBeVisible();

  await (await groupLink(nav, "Filament", "Catalog")).click();
  await expect(page).toHaveURL("/filament/catalog");
  await (await workspaceLink(nav, "Library")).click();
  await page.getByRole("main").getByRole("link", { name: "Add to Library" }).first().click();
  await expect(page).toHaveURL("/workspace/library/import");
  await (await groupLink(nav, "Filament", "Catalog")).click();
  await expect(page).toHaveURL("/filament/catalog");
  await (await workspaceLink(nav, "Library")).click();
  await expect(page).toHaveURL("/workspace/library");
  same();
});

test("an unfinished Library intake does not replace the section return or canonical link", async ({ page }) => {
  await signIn(page);
  const bookmark = "/workspace/library?from=bookmark";
  await page.goto(bookmark);
  const same = samePage(page);
  const sidebar = page.getByRole("complementary");
  const nav = sidebar.getByRole("navigation", { name: "Main" });
  const main = page.getByRole("main");
  await main.getByRole("link", { name: "Add to Library", exact: true }).click();
  await expect(page).toHaveURL("/workspace/library/import");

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

test("Library returns to the exact project and scroll position after visiting Discover and Printers", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 430 });
  await signIn(page);
  const title = "Workspace return clip";
  await importClip(page, "return-clip.3mf", title);
  const { project, revision } = await originalLink(page);
  const bookmark = `/workspace/library/projects/${project}?from=return#revision-${revision}`;
  await page.goto(bookmark);
  const same = samePage(page);
  const main = page.getByRole("main");
  const nav = page.getByRole("navigation", { name: "Main" });
  const savedRevision = main.getByRole("group", { name: "return-clip.3mf, revision 1", exact: true });
  await expect(savedRevision).toBeVisible();

  await page.evaluate(() => window.scrollTo(0, 120));
  await expect.poll(() => scrollTop(page)).toBe(120);
  const discover = await workspaceLink(nav, "Discover");
  const library = nav.getByRole("link", { name: "Library", exact: true });
  // Follow the shell link without changing the scroll position being saved.
  await discover.evaluate((link) => link.focus({ preventScroll: true }));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/workspace/discover");
  await expect(discover).toHaveAttribute("aria-current", "page");
  await expect(library).not.toHaveAttribute("aria-current");
  await (await groupLink(nav, "Printers", "All printers")).click();
  await expect(page).toHaveURL("/");

  await expandWorkspace(nav);
  await expect(library).toHaveAttribute("href", "/workspace/library");
  await library.click();
  await expect(page).toHaveURL(bookmark);
  await expect(library).toHaveAttribute("aria-current", "page");
  await expect(discover).not.toHaveAttribute("aria-current");
  await expect(savedRevision).toBeVisible();
  await expect.poll(() => scrollTop(page)).toBe(120);

  await library.click();
  await expect(page).toHaveURL("/workspace/library");
  expect(await scrollTop(page)).toBe(0);
  await page.goBack();
  await expect(page).toHaveURL(bookmark);
  await expect(main.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await page.goForward();
  await expect(page).toHaveURL("/workspace/library");
  same();
});

test("a project whose files load after its scroll position is restored stays there", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 430 });
  await signIn(page);
  await importClip(page, "late-clip.3mf", "Late files clip");
  const { project, revision } = await originalLink(page);
  const files = Promise.withResolvers<void>();
  await page.route(`**/library/${project}/files`, async (route) => {
    await files.promise;
    await route.continue();
  });
  const bookmark = `/workspace/library/projects/${project}?from=return#revision-${revision}`;
  await page.goto(bookmark);
  const main = page.getByRole("main");
  const nav = page.getByRole("navigation", { name: "Main" });
  const loading = main.getByText("Loading project files…", { exact: true });
  await expect(loading).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 120));
  await expect.poll(() => scrollTop(page)).toBe(120);

  await (await groupLink(nav, "Printers", "All printers")).click();
  await expect(page).toHaveURL("/");
  await (await workspaceLink(nav, "Library")).click();
  await expect(loading).toBeVisible();
  await expect.poll(() => scrollTop(page)).toBe(120);

  files.resolve();
  const savedRevision = main.getByRole("group", { name: "late-clip.3mf, revision 1", exact: true });
  await expect(savedRevision).toBeFocused();
  expect(await scrollTop(page)).toBe(120);

  await page.goto("/workspace/library");
  await page.goto(bookmark);
  await expect(savedRevision).toBeFocused();
  await expect(savedRevision).toBeInViewport();
});
