import { expect, test } from "@playwright/test";
import { type ReleaseManifest, releaseManifestId } from "../host/web/src/release-manifest";
import { signIn } from "./sign-in";

test("installed editor links are available from the desktop group, but not its phone version", async ({ page }) => {
  await signIn(page);
  const editor = {
    id: "cad",
    routes: [{ path: "/workspace/cad", element: "cad-page" }],
    sidebar: [{ path: "/workspace/cad", label: "CAD", group: "workspace", desktopOnly: true }],
    elements: [],
    settingsSections: [],
    apiBase: "/api/cad/",
  } satisfies ReleaseManifest["apps"][number];
  const script = new RegExp(`(<script[^>]*id="${releaseManifestId}"[^>]*>)([^<]*)`);
  // This only supplies the install facts. The release under test does not yet ship an editor.
  await page.route(
    (url) => url.pathname === "/",
    async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace(script, (_, tag: string, json: string) => {
        const { apps }: ReleaseManifest = JSON.parse(json);
        return tag + JSON.stringify({ apps: [...apps, editor] });
      });
      await route.fulfill({ response, body });
    },
  );
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.reload();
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
