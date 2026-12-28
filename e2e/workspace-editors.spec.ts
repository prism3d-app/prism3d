import { expect, test } from "@playwright/test";
import { workspaceButton } from "./shell-navigation";
import { signIn } from "./sign-in";

test("a desktop-only link to the installed CAD editor is not offered on the phone", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await signIn(page);
  const nav = page.getByRole("navigation", { name: "Main" });
  const workspace = workspaceButton(nav);
  const cad = nav.getByRole("link", { name: "CAD", exact: true, includeHidden: true });
  const slicer = nav.getByRole("link", { name: "Slicer", exact: true, includeHidden: true });
  await workspace.hover();
  await expect(cad).toBeVisible();
  await expect(cad).toHaveAttribute("href", "/workspace/cad");
  await expect(slicer).toHaveAttribute("href", "/workspace/slicer");
  await cad.focus();

  await page.setViewportSize({ width: 390, height: 844 });
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  await expect(menu).toBeFocused();
  await menu.click();
  await workspace.click();
  await expect(nav.getByRole("link", { name: "Library", exact: true })).toBeVisible();
  await expect(cad).toHaveCount(0);
  await expect(slicer).toHaveCount(0);
});
