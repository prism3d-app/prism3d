import { randomUUID } from "node:crypto";
import { expect, type Page, type Route, type TestInfo } from "@playwright/test";
import { strFromU8, strToU8, zipSync } from "fflate";
import type { ViewportView } from "../shared/web/src/viewport/surface";
import { clipMesh, importClip, originalLink, parts, saveMesh } from "./projects-owner-files";
import { canCheckPixels } from "./viewport-support";

function wideModel() {
  const path = "3D/3dmodel.model";
  const xml = strFromU8(parts[path]).replace('x="10"', 'x="60"');
  return {
    name: "wide.3mf",
    mimeType: "model/3mf",
    buffer: Buffer.from(zipSync({ ...parts, [path]: strToU8(xml) })),
  };
}

async function expectChosenPixels(page: Page, browserName: string, info: TestInfo) {
  const view = page.locator("slicer-page viewport-view");
  const canvas = view.locator("canvas");
  await expect(canvas).toBeVisible();
  // The later revision is 60 mm wide. The selected earlier mesh is still 10 mm wide.
  await expect
    .poll(() =>
      view.evaluate((element: ViewportView) => element.bodies.find(({ id }) => id === "3mf:0:0")?.geometry.points[3]),
    )
    .toBe(10);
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
  await importClip(page, "narrow.3mf", "Slicer revision fixture");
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
      multipart: { save_id: randomUUID(), parent_revision_id: original.revision, file: wideModel() },
    });
    expect(saved.status()).toBe(201);
    expect(await saved.json()).not.toMatchObject({ revision_id: original.revision });
  } finally {
    release.resolve();
    await page.unroute(original.href, hold);
  }
  await expect(page.getByText("Slicer revision fixture / Revision 1")).toBeVisible();
  await expectChosenPixels(page, browserName, info);
}
