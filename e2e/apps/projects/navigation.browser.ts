import { expect } from "@playwright/test";
import { answerDestinations, libraryApi, test } from "./fixtures";

test("a mobile Workspace bookmark opens Library and keeps its address on reload", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const bookmark = "/workspace?from=bookmark";
  const publication = page.waitForResponse("**/published/owner/projects/elements/projects-page.js");
  await page.goto(bookmark);
  expect((await publication).status()).toBe(200);
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: "Library", level: 1, exact: true })).toBeVisible();
  await page.reload();
  await expect(page).toHaveURL(bookmark);
  await expect(page.locator("prism3d-frame,settings-page")).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Main", exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Print queue", exact: true })).toHaveCount(0);
  await expect(main.getByRole("link", { name: "Go to Discover", exact: true })).toHaveAttribute(
    "href",
    "/workspace/discover",
  );
  await expect(main.getByRole("heading", { level: 1 })).toHaveText(["Library"]);
  await expect(main.getByRole("heading", { name: "Projects", exact: true })).toHaveCount(0);
  await expect(main.getByRole("navigation", { name: "Library", exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "My Designs", exact: true })).toHaveCount(0);
});

test("an expired Library import session offers the precise bookmark as its sign-in return", async ({ page }) => {
  const bookmark = "/workspace/library/import?source=listing";
  await answerDestinations(page);
  let expired = true;
  await page.route(`**${libraryApi}`, (route) => (expired ? route.fulfill({ status: 401 }) : route.fallback()));
  await page.goto(bookmark);
  await expect(page.getByRole("alert")).toHaveAttribute("data-error", "sign_in");
  const signIn = page.getByRole("link", { name: "Sign in", exact: true });
  await expect(signIn).toHaveAttribute("href", `/login?next=${encodeURIComponent(bookmark)}`);
  await expect(page.getByRole("form", { name: "Import 3MF" })).toHaveCount(0);
  expired = false;
  await page.reload();
  await expect(page).toHaveURL(bookmark);
  await expect(page.getByRole("form", { name: "Import 3MF" })).toBeVisible();
});

test("a Discover bookmark without a search provider links to its Settings destination", async ({ page }) => {
  await page.route("**/api/projects/discover/settings", (route) =>
    route.fulfill({ json: { providers: [], credentials_available: true, communities: [] } }),
  );
  const bookmark = "/workspace/discover?from=bookmark";
  await page.goto(bookmark);
  const main = page.getByRole("main");
  const setup = main.getByRole("heading", { name: "Discover needs a search provider" });
  await expect(setup).toBeVisible();
  await page.reload();
  await expect(page).toHaveURL(bookmark);
  await expect(main.getByRole("heading", { level: 1 })).toHaveText(["Discover"]);
  await expect(setup).toBeVisible();
  await expect(main.getByRole("navigation", { name: "Library", exact: true })).toHaveCount(0);
  await expect(main.getByRole("link", { name: "Open Library settings" })).toHaveAttribute(
    "href",
    "/settings?category=projects",
  );
});
