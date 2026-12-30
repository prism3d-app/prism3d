import { randomUUID } from "node:crypto";
import { expect, type Page, type Route, type TestInfo } from "@playwright/test";
import { strToU8 } from "fflate";
import type { ViewportView } from "../shared/web/src/viewport/surface";
import { clipFile, clipMesh, importClip, originalLink, saveMesh } from "./projects-owner-files";
import { canCheckPixels } from "./viewport-support";

const embedded = "Metadata/machine_settings_1.config";

export async function expectClipWidth(page: Page, width: number) {
  const view = page.locator("slicer-page viewport-view");
  await expect(view.locator("canvas")).toBeVisible();
  await expect
    .poll(() =>
      view.evaluate((element: ViewportView) => element.bodies.find(({ id }) => id === "3mf:0:0")?.geometry.points[3]),
    )
    .toBe(width);
  return view;
}

async function expectChosenPixels(page: Page, browserName: string, info: TestInfo) {
  // The later revision is 60 mm wide. The selected earlier mesh is still 10 mm wide.
  const view = await expectClipWidth(page, 10);
  const canvas = view.locator("canvas");
  if (!(await canCheckPixels(view, browserName, info))) return;
  const showSolid = (visible: boolean) =>
    view.evaluate(async (element: ViewportView, visible) => {
      element.bodies = element.bodies.map((body) => (body.geometry.lines ? body : { ...body, visible }));
      await element.updateComplete;
      await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    }, visible);
  await showSolid(false);
  const grid = await canvas.screenshot();
  await showSolid(true);
  const rendered = await canvas.screenshot();
  expect(rendered.equals(grid), "the selected 3MF solid adds rendered pixels").toBe(false);
  await info.attach("Selected Library revision in Slicer", { body: rendered, contentType: "image/png" });
}

/** The real Projects publication and authenticated original endpoint in both shipped releases. */
export async function openEarlierFromLibrary(
  page: Page,
  browserName: string,
  info: TestInfo,
  layout: "desktop" | "small" = "desktop",
) {
  const small = layout === "small";
  await page.setViewportSize(small ? { width: 1024, height: 720 } : { width: 1360, height: 960 });
  await page.emulateMedia({ colorScheme: small ? "dark" : "light" });
  await importClip(page, "narrow.3mf", "Slicer revision fixture", { [embedded]: strToU8('{"name":"Fixture"}') });
  const original = await originalLink(page);
  await saveMesh(page, { number: 1, parent: null, mesh: clipMesh(15) });
  await page.goto("/workspace/slicer");
  await page.getByRole("button", { name: "From Library", exact: true }).click();
  const chooser = page.locator("projects-choose-file");
  await chooser.getByRole("button", { name: "Slicer revision fixture", exact: true }).click();
  const earlier = chooser.getByRole("button", { name: /narrow\.3mf Revision 1/ });
  await expect(earlier).toBeVisible();
  await expect(chooser.getByRole("button", { name: /clip\.obj/ })).toHaveCount(0);
  const capture = info.outputPath(`slicer-library-${layout}.png`);
  await page.screenshot({ path: capture });
  await info.attach("Library revision chooser", { path: capture, contentType: "image/png" });

  const reading = page.waitForRequest((request) => new URL(request.url()).pathname.endsWith("/original"));
  const release = Promise.withResolvers<void>();
  const hold = async (route: Route) => {
    await release.promise;
    await route.continue();
  };
  await page.route(original.href, hold);
  try {
    await earlier.click();
    expect(new URL((await reading).url()).pathname).toBe(original.href);
    await expect(page.getByRole("progressbar", { name: "Opening narrow.3mf" })).toBeVisible();
    const saved = await page.request.post(`/api/projects/library/${original.project}/files`, {
      headers: { "X-Prism3D-Upload": "1" },
      multipart: { save_id: randomUUID(), parent_revision_id: original.revision, file: clipFile("wide.3mf", 60) },
    });
    expect(saved.status()).toBe(201);
    expect(await saved.json()).not.toMatchObject({ revision_id: original.revision });
  } finally {
    release.resolve();
  }
  const prompt = page.getByRole("region", { name: "Opening with warnings" });
  await expect(prompt.getByText(embedded, { exact: true })).toBeVisible();
  await expect(page.locator("viewport-view")).toHaveCount(0);
  await prompt.getByRole("button", { name: "Continue with warnings" }).press("Enter");
  await expect(page.getByText("Slicer revision fixture / Revision 1")).toBeVisible();
  const review = page.getByRole("button", { name: "Review items" });
  await review.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Unreadable items" });
  await expect(dialog.getByText(embedded, { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Back to plate" }).press("Enter");
  await expect(review).toBeFocused();
  await page.unroute(original.href, hold);
  await expectChosenPixels(page, browserName, info);
}
