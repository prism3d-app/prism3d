import { expect, test } from "@playwright/test";
import { expectDefaultLocalLibrary } from "./projects-release-storage";
import { addDiscoverCommunity, openDiscoverSettings } from "./projects-settings";
import { required } from "./required";
import { workspaceLink } from "./shell-navigation";
import { signIn } from "./sign-in";

test("the Projects gate sends an unsigned project bookmark to sign-in with its exact destination", async ({
  request,
}) => {
  const bookmark = "/workspace/library/projects/d4464fe5-f670-41c5-a3a0-becd71e938ff?view=list";
  const response = await request.get(bookmark, { maxRedirects: 0 });
  expect(response.status()).toBe(302);
  const login = await request.get(required(response.headers()["location"], "a redirect to sign-in"), {
    maxRedirects: 0,
  });
  expect(login.status()).toBe(303);
  const url = new URL(required(login.headers()["location"], "a redirect to the login page"), login.url());
  expect(url.pathname).toBe("/login");
  expect(url.searchParams.get("next")).toBe(bookmark);
});

test("the project API refuses a profile header without a Prism3D session", async ({ request }) => {
  const refused = await request.get("/api/projects/health", {
    headers: { "X-Prism3D-Profile": "d4464fe5-f670-41c5-a3a0-becd71e938ff" },
  });
  expect(refused.status()).toBe(401);
});

test("Library explains sign-in even if the web bundle fails to load", async ({ page }) => {
  await page.route("**/assets/*.js", (route) => route.abort());
  await page.goto("/workspace/library");
  await expect(page.getByText(/Library requires sign-in/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to workshop" })).toHaveAttribute("href", "/");
});

test("the Workspace root opens Library without changing its address", async ({ page }) => {
  await page.goto("/workspace");
  await page.getByRole("link", { name: "Continue with Sandbox" }).click();
  const library = page.getByRole("heading", { name: "Library", level: 1, exact: true });
  await expect(library).toBeVisible();
  await expect(page).toHaveURL("/workspace");
  await page.reload();
  await expect(library).toBeVisible();
  await expect(page).toHaveURL("/workspace");
});

test("a protected My Designs bookmark returns after sign-in and keeps mobile history", async ({ page }) => {
  const bookmark = "/workspace/designs?from=bookmark";
  await page.goto(bookmark);
  await page.getByRole("link", { name: "Continue with Sandbox" }).click();
  await expect(page).toHaveURL(bookmark);
  await expect(page.getByRole("heading", { name: "Workspace", level: 1 })).toBeVisible();
  await page.reload();
  await page.setViewportSize({ width: 390, height: 844 });
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  const main = page.getByRole("navigation", { name: "Main" });
  await menu.click();
  await expect(await workspaceLink(main, "Library")).toHaveAttribute("aria-current", "page");
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(menu).toBeFocused();
  const browse = page.getByRole("link", { name: "Browse Library" });
  await browse.click();
  await expect(page).toHaveURL("/workspace/library");
  await expect(page.getByRole("link", { name: "Projects", exact: true })).toHaveAttribute("aria-current", "page");
  await page.goBack();
  await expect(page).toHaveURL(bookmark);
  await expect(browse).toBeFocused();
  await page.goForward();
  await expect(page.getByRole("heading", { name: "Library", level: 1 })).toBeVisible();
  const designs = page.getByRole("main").getByRole("link", { name: "My Designs", exact: true });
  await expect(designs).toHaveAttribute("href", "/workspace/designs");
  await designs.click();
  await expect(page).toHaveURL("/workspace/designs");
  await expect(page.getByRole("link", { name: "Print uploads", exact: true })).toHaveAttribute(
    "href",
    "/workspace/uploads",
  );
  await expect(main).toBeHidden();
});

test("Discover and its settings use the existing Prism3D sign-in", async ({ page }) => {
  await signIn(page);
  await expectDefaultLocalLibrary(page);
  const nav = page.getByRole("navigation", { name: "Main" });
  await (await workspaceLink(nav, "Library")).click();
  await expect(page).toHaveURL("/workspace/library");
  await (await workspaceLink(nav, "Discover")).click();
  await expect(page).toHaveURL("/workspace/discover");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Discover needs a search provider" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Discover", exact: true })).toHaveAttribute("aria-current", "page");
  await openDiscoverSettings(page);
  for (const name of ["Brave Search", "Tavily"]) {
    const provider = page.getByRole("group", { name });
    await expect(provider.getByText(name, { exact: true })).toBeVisible();
    await expect(provider.getByRole("button", { name: "Add" })).toBeEnabled();
  }

  const remove = await addDiscoverCommunity(page, "Model club", "models.example");
  await remove.click();
  await expect(remove).toHaveCount(0);
  await expect(page.getByText("Community removed.", { exact: true })).toBeVisible();
});
