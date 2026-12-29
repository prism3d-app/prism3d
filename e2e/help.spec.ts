import { expect, test } from "@playwright/test";
import { onlyAppOrigin } from "./help-network";
import { expectPrintQueue } from "./production-placeholder";
import { groupLink } from "./shell-navigation";
import { signIn } from "./sign-in";

test("Print queue Help links the private uploads and print monitor guides", async ({ page }) => {
  await signIn(page);
  const check = await onlyAppOrigin(page);
  const sidebar = page.getByRole("complementary");
  await (await groupLink(sidebar, "Printers", "Print queue")).click();
  await expectPrintQueue(page);
  await sidebar.getByRole("link", { name: "Help", exact: true }).click();
  const help = page.getByRole("region", { name: "Print queue" });
  const uploadHelp = "/help/production/print-uploads";
  await expect(help.locator(`a[href="${uploadHelp}"]`)).toBeVisible();
  await help.locator('a[href="/help/production/availability"]').click();
  const article = page.getByRole("article");
  await expect(article.locator(`a[href="${uploadHelp}"]`)).toBeVisible();
  await article.locator('a[href="/help/printers/monitor"]').click();
  await expect(page).toHaveURL("/help/printers/monitor");
  await expect(article.getByRole("figure")).toBeVisible();
  await page.goBack();
  await article.locator(`a[href="${uploadHelp}"]`).click();
  await expect(page).toHaveURL(uploadHelp);
  await expect(article.getByRole("heading", { name: "Keep or recover a print upload" })).toBeVisible();
  check();
});

test("Workshop Help searches real indexes and follows a Filament link to the installed Printers page", async ({
  page,
}) => {
  await signIn(page);
  const check = await onlyAppOrigin(page);
  await page.getByRole("complementary").getByRole("link", { name: "Help", exact: true }).click();
  await page.getByRole("searchbox").fill("blue shelf");
  await page.getByRole("link", { name: "Find a spool · Filament" }).click();
  await expect(page).toHaveURL("/help/filament/find-spool");
  const article = page.getByRole("article", { name: "Find a spool" });
  const link = article.locator('a[data-help="printers.fleet"]');
  await expect(link).toHaveAttribute("href", "/help/printers/fleet#search-by-name-or-model");
  await link.click();
  await expect(page).toHaveURL("/help/printers/fleet#search-by-name-or-model");
  await expect(page.getByRole("article").getByRole("heading", { name: "Search by name or model" })).toBeInViewport();
  check();
});

test("Workshop Help can read the printer card screenshot from the installed Printers publication", async ({ page }) => {
  await signIn(page);
  const check = await onlyAppOrigin(page);
  await page.goto("/help");
  await page.getByRole("searchbox").fill("Moonraker");
  // General can finish loading a matching article above this result while the pointer moves.
  await page.getByRole("link", { name: "Connect a printer · Printers" }).press("Enter");
  const article = page.getByRole("article");
  await article.locator('a[href="/help/printers/monitor"]').click();
  const card = article.getByRole("figure").getByRole("img");
  await expect(card).toBeVisible();
  await card.evaluate((image: HTMLImageElement) => image.decode());
  check();
});

test("Settings keeps the real Help panel across categories and replaces it only on Learn more", async ({ page }) => {
  await page.setViewportSize({ width: 1356, height: 900 });
  await signIn(page);
  const check = await onlyAppOrigin(page);
  await page.goto("/settings");
  const people = page.getByRole("region", { name: "People" });
  const categories = page.getByRole("navigation", { name: "Settings categories" });
  const width = await categories.evaluate((node) => node.clientWidth);
  const panel = page.getByRole("dialog", { name: "Help" });
  await people.getByRole("button", { name: "Learn more" }).click();
  const article = panel.getByRole("article", { name: "Manage people and devices" });
  await expect(article).toBeVisible();
  expect(await categories.evaluate((node) => node.clientWidth)).toBeLessThan(width);
  await categories.getByRole("link", { name: "Printers" }).click();
  const question = page.getByRole("button", { name: "Help for Default view" });
  await question.press("Enter");
  await expect(page.getByRole("tooltip")).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Fleet display" }).getByRole("button", { name: "Learn more" }),
  ).toHaveCount(1);
  await expect(article).toBeVisible();
  await categories.getByRole("link", { name: "General" }).click();
  const signInHelp = page.getByRole("region", { name: "Sign-in" }).getByRole("button", { name: "Learn more" });
  await signInHelp.focus();
  await expect(article).toBeVisible();
  await signInHelp.press("Enter");
  await expect(panel.getByRole("article", { name: "Workshop sign-in" })).toBeVisible();
  await panel.getByRole("button", { name: "Close help" }).click();
  await expect(panel).toHaveCount(0);
  await expect(signInHelp).toBeFocused();
  await expect.poll(() => categories.evaluate((node) => node.clientWidth)).toBe(width);
  check();
});

test("a phone tooltip opens its section in a sheet and returns focus to Settings", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await page.goto("/settings");
  const question = page.getByRole("button", { name: "Help for Account recovery" });
  const panel = page.getByRole("dialog", { name: "Help" });
  const more = page.getByRole("region", { name: "People" }).getByRole("button", { name: "Learn more" });
  await question.press("Enter");
  await page.keyboard.press("Tab");
  await expect(more.last()).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(panel).toBeVisible();
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  expect(await panel.evaluate((node) => node.matches(":modal"))).toBe(true);
  const bookmark = "/help/settings/people#recover-your-profile";
  await expect(panel.getByRole("link", { name: "Open in Help" })).toHaveAttribute("href", bookmark);
  await expect(panel.getByRole("article")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(question).toBeFocused();
  await question.click();
  await more.last().click();
  await panel.getByRole("link", { name: "Open in Help" }).click();
  await expect(page).toHaveURL(bookmark);
  await expect(page.getByRole("article")).toBeVisible();
  await page.getByRole("link", { name: "Open Settings →" }).click();
  await expect(page).toHaveURL("/settings#people");
  await expect(page.getByRole("region", { name: "People" })).toBeFocused();
});

test("General cards open the installed Settings articles and Help returns to Network", async ({ page }) => {
  await signIn(page);
  const check = await onlyAppOrigin(page);
  await page.goto("/settings");
  const panel = page.getByRole("dialog", { name: "Help" });
  const open = panel.getByRole("link", { name: "Open in Help" });
  for (const [name, id] of [
    ["People", "people"],
    ["Home Assistant", "home-assistant"],
    ["AI providers", "ai-providers"],
    ["Connected accounts", "connected-accounts"],
    ["Network", "network"],
  ] as const) {
    const card = page.getByRole("region", { name, exact: true });
    await card.getByRole("button", { name: "Learn more" }).press("Enter");
    await expect(open).toHaveAttribute("href", `/help/settings/${id}`);
    await expect(panel.getByRole("article")).toBeVisible();
  }
  await open.click();
  await page.getByRole("link", { name: "Open Settings →" }).press("Enter");
  await expect(page.getByRole("region", { name: "Network" })).toBeFocused();
  check();
});

test("a printer card opens its own Help and the bookmark returns to that installed category", async ({ page }) => {
  await signIn(page);
  const check = await onlyAppOrigin(page);
  await page.goto("/settings?category=printers");
  const cameras = page.getByRole("region", { name: "Cameras view" });
  await cameras.getByRole("button", { name: "Learn more" }).press("Enter");
  const panel = page.getByRole("dialog", { name: "Help" });
  await expect(panel.getByRole("article")).toBeVisible();
  await panel.getByRole("link", { name: "Open in Help" }).click();
  await expect(page).toHaveURL("/help/printers/cameras-view");
  await page.getByRole("link", { name: "Open Settings →" }).press("Enter");
  await expect(cameras).toBeFocused();
  await expect(
    page.getByRole("navigation", { name: "Settings categories" }).getByRole("link", { name: "Printers" }),
  ).toHaveAttribute("aria-current", "page");
  check();
});
