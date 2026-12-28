import { expect, test } from "@playwright/test";
import { signIn } from "./sign-in";

test("installed editor links are available from the desktop group, but not its phone version", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await signIn(page);
  const nav = page.getByRole("navigation", { name: "Main" });
  const workspace = nav.getByRole("button", { name: "Workspace", exact: true });
  const cad = nav.getByRole("link", { name: "CAD", exact: true });
  await workspace.hover();
  await expect(cad).toHaveAttribute("href", "/workspace/cad");
  await expect(nav.getByRole("link", { name: "Slicer", exact: true })).toHaveCount(0);
  await cad.focus();

  await page.setViewportSize({ width: 390, height: 844 });
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  await expect(menu).toBeFocused();
  await menu.click();
  await workspace.click();
  await expect(nav.getByRole("link", { name: "Library", exact: true })).toBeVisible();
  await expect(cad).toHaveCount(0);
});
