import { expect, type Page } from "@playwright/test";

export const cadPath = "/workspace/cad";

/** What the page of a release has around CAD: the navigation, and nothing else. */
async function expectFilled(page: Page) {
  const size = page.viewportSize();
  const sidebar = await page.locator("prism3d-frame > .sidebar").boundingBox();
  const cad = await page.locator("main > cad-page").boundingBox();
  if (!size || !sidebar || !cad) throw new Error("Expected the navigation with CAD beside it");
  expect(cad).toEqual({ x: sidebar.width, y: 0, width: size.width - sidebar.width, height: size.height });
}

/** The engine loads from the release's own assets and is ready for an empty design. */
export async function startBlankDesign(page: Page) {
  await expect(page.getByRole("button", { name: "From Library" })).toBeVisible();
  await expectFilled(page);
  const loaded = page.context().waitForEvent("response", (response) => response.url().endsWith(".wasm"));
  await page.getByRole("button", { name: "Blank design" }).click();
  const engine = await loaded;
  expect([engine.status(), engine.headers()["content-type"]]).toEqual([200, "application/wasm"]);
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await expect(page.getByRole("main").getByRole("alert")).toHaveCount(0);
  await expectFilled(page);
  return new URL(engine.url()).pathname;
}

/** A phone gets a way back to Library, and nothing of CAD but its page. */
export async function expectNoCadOnPhone(page: Page, library: string) {
  await page.setViewportSize({ width: 390, height: 844 });
  const loaded: string[] = [];
  page.on("request", (request) => loaded.push(new URL(request.url()).pathname));
  await page.reload();
  await expect(page.getByRole("heading", { name: "Use a wider screen" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Go to Library" })).toHaveAttribute("href", library);
  expect(loaded.filter((path) => /cad-start|cad-editor|worker|\.wasm$/.test(path))).toEqual([]);
  expect(page.workers()).toEqual([]);
}
