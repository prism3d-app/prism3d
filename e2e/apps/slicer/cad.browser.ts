import { expect, test } from "@playwright/test";
import { writeArchive } from "../../../shared/web/src/archive";
import { digestOf, writeResult } from "../../../shared/web/src/cad/result";
import { IDENTITY, place } from "../../../shared/web/src/viewport/geometry";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { userSession } from "../session";

const leaves = [
  { id: "s_hinge/1", name: "Left leaf", points: [8, 12, 0, 16, 12, 0, 8, 15, 0, 8, 12, 6] },
  // The same asymmetric solid, turned 90° and offset in all three axes.
  { id: "s_hinge/2", name: "Right leaf", points: [55, 20, 4, 55, 28, 4, 52, 20, 4, 55, 20, 10] },
];

async function savedHinge() {
  const encoder = new TextEncoder();
  const design = encoder.encode(
    JSON.stringify({
      format: "prism3d.design",
      version: 1,
      units: "mm",
      parameters: [],
      // A saved result can be opened even when its design step cannot run here.
      steps: [
        { id: "s_hinge", type: "fixture-hinge", version: 1, name: "Hinge", madeBy: "person", enabled: true, input: {} },
      ],
      bodies: leaves.map(({ id, name }) => ({ id, name })),
    }),
  );
  const { text, meshes } = writeResult({
    design: digestOf(design),
    bodies: leaves.map(({ id, points }) => ({
      id,
      mesh: {
        points: new Float32Array(points),
        triangles: new Uint32Array([0, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3]),
      },
    })),
  });
  return writeArchive(new Map([["design.json", design], ["result.json", encoder.encode(text)], ...meshes]));
}

test("a saved CAD file from this device keeps both named bodies in place on one plate", async ({ page, context }) => {
  const file = await savedHinge();
  await userSession(page);
  // Opening the saved shapes must not depend on the optional slicing catalog.
  await context.route("**/api/slicer/**", (route) => route.abort());
  const workers: string[] = [];
  const kernels: string[] = [];
  page.on("worker", (worker) => workers.push(worker.url()));
  context.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.endsWith(".wasm")) kernels.push(pathname);
  });
  await page.goto("/workspace/slicer");
  const picker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "From this device" }).click();
  await (await picker).setFiles({
    name: "Hinge.cad",
    mimeType: "application/zip",
    buffer: Buffer.from(await file.arrayBuffer()),
  });

  const plates = page.getByRole("region", { name: "Plates and parts" });
  await expect(plates.getByRole("button", { name: /^Plate \d/, pressed: true })).toHaveCount(1);
  await expect(plates.getByRole("button", { name: /^Plate \d/, pressed: false })).toHaveCount(0);
  await expect(plates.getByRole("button", { name: "Plate 01", exact: true })).toHaveAttribute("aria-pressed", "true");
  const rows = plates.getByRole("list", { name: "Parts on plate 01" }).getByRole("listitem");
  await expect(rows).toHaveCount(2);
  for (const { name } of leaves) await expect(rows.getByText(name, { exact: true })).toBeVisible();

  const view = page.locator("viewport-view");
  await expect(view.locator("canvas")).toBeVisible();
  await expect
    .poll(async () => {
      const bodies = await view.evaluate((element: ViewportView) =>
        element.bodies
          .filter(({ geometry, visible }) => !geometry.lines && visible !== false)
          .map(({ id, geometry, transform }) => ({ id, points: Array.from(geometry.points), transform })),
      );
      // Compare plate-space coordinates, whether placement is baked or passed as a transform.
      return bodies.map(({ id, points, transform = IDENTITY }) => ({
        id,
        points: Array.from({ length: points.length / 3 }, (_, vertex) => {
          const [x = NaN, y = NaN, z = NaN] = points.slice(vertex * 3, vertex * 3 + 3);
          return place([x, y, z], transform);
        }).flat(),
      }));
    })
    .toEqual(leaves.map(({ id, points }) => ({ id: `cad:${id}`, points })));
  expect(kernels).toEqual([]);
  expect(workers.map((url) => new URL(url).pathname.split("/").at(-1)?.split("-")[0])).toEqual(["model.worker"]);
});
