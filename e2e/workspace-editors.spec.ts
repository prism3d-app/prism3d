import { expect, test } from "@playwright/test";
import { type ReleaseManifest, releaseManifestId } from "../host/web/src/release-manifest";
import { workspaceButton } from "./shell-navigation";
import { signIn } from "./sign-in";

test("a desktop-only link to the installed CAD editor is not offered on the phone", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await signIn(page);
  const script = new RegExp(`(<script[^>]*id="${releaseManifestId}"[^>]*>)([^<]*)`);
  await page.route(
    (url) => url.pathname === "/",
    async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace(script, (_, tag: string, json: string) => {
        const release: ReleaseManifest = JSON.parse(json);
        // Supply only the desktop destination; the real CAD app owns the route and publication.
        const apps = release.apps.map((app) =>
          app.id === "cad"
            ? { ...app, sidebar: [{ path: "/workspace/cad", label: "CAD", group: "workspace", desktopOnly: true }] }
            : app,
        );
        return tag + JSON.stringify({ apps });
      });
      await route.fulfill({ response, body });
    },
  );
  await page.reload();
  const nav = page.getByRole("navigation", { name: "Main" });
  const workspace = workspaceButton(nav);
  const cad = nav.getByRole("link", { name: "CAD", exact: true });
  await workspace.hover();
  await expect(cad).toHaveAttribute("href", "/workspace/cad");
  const slicer = nav.getByRole("link", { name: "Slicer", exact: true });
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
