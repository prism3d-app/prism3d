import { expect, type Page, test } from "@playwright/test";
import { strToU8, zipSync } from "fflate";
import type { Vector } from "../../../shared/web/src/viewport";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { userSession } from "../session";

const view = (page: Page) => page.locator("viewport-view");
const toggle = (page: Page) => view(page).getByRole("button", { name: "Measure", exact: true });
const card = (page: Page) => view(page).getByRole("region", { name: "Measure" });
const picks = (page: Page) => card(page).locator(".viewport-view-measure-part");

/** Two 3MF plates share a mesh with a two-triangle flat face and one sloping triangle. */
function plates() {
  const vertices = [
    [0, 0, 0],
    [12, 0, 0],
    [0, 12, 0],
    [24, 0, 0],
    [12, 12, 12],
    [12, 12, 0],
  ].map(([x, y, z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`);
  const mesh = `<mesh><vertices>${vertices.join("")}</vertices><triangles>
    <triangle v1="0" v2="1" v3="2"/><triangle v1="1" v2="5" v3="2"/><triangle v1="1" v2="3" v3="4"/>
    </triangles></mesh>`;
  const plate = (id: number) => `<plate><metadata key="plater_id" value="${id}"/>
    <model_instance><metadata key="object_id" value="${id}"/><metadata key="instance_id" value="0"/></model_instance></plate>`;
  return Buffer.from(
    zipSync({
      "[Content_Types].xml": strToU8(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`),
      "_rels/.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/main.model"/></Relationships>`),
      "3D/main.model": strToU8(`<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
        <resources><object id="1" name="Ramp">${mesh}</object><object id="2" name="Spare">${mesh}</object></resources>
        <build><item objectid="1" transform="0 2 0 -2 0 0 0 0 1 30 20 4"/>
        <item objectid="2" transform="0 2 0 -2 0 0 0 0 1 102 20 4"/></build></model>`),
      "Metadata/model_settings.config": strToU8(`<config>${plate(1)}${plate(2)}</config>`),
      "Metadata/project_settings.config": strToU8(JSON.stringify({ printable_area: ["0x0", "60x0", "60x80", "0x80"] })),
    }),
  );
}

async function clickLocation(page: Page, location: Vector) {
  const point = await view(page).evaluate((element: ViewportView, location) => {
    const canvas = element.querySelector("canvas");
    const sight = element.sight;
    if (!sight || !canvas) throw new Error("Missing the plate view");
    const { left, top } = canvas.getBoundingClientRect();
    const [x, y] = sight.place(location);
    if (document.elementFromPoint(left + x, top + y) !== canvas) {
      throw new Error("The chosen location is not on the exposed canvas");
    }
    return { x: left + x, y: top + y };
  }, location);
  await page.mouse.click(point.x, point.y);
}

test.beforeEach(async ({ page }) => {
  await userSession(page);
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles({ name: "Ramps.3mf", mimeType: "model/3mf", buffer: plates() });
  await page.getByRole("button", { name: "Plates & parts" }).click();
  await expect(toggle(page)).toBeEnabled();
  await view(page).getByRole("button", { name: "Views", exact: true }).click();
  await view(page).getByRole("button", { name: "Top", exact: true }).click();
  await view(page).getByRole("button", { name: "Fit", exact: true }).click();
});

test("clicked mesh locations give copyable plate readings without editing the model", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const snapshot = await view(page).evaluateHandle((element: ViewportView) => ({
    bodies: element.bodies,
    camera: element.camera,
  }));
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") writes.push(request.url());
  });
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
  await clickLocation(page, [40, 32, 0]);
  await expect(picks(page)).toHaveCount(0);
  await clickLocation(page, [24, 26, 4]);
  await expect(picks(page)).toHaveCount(1);
  await clickLocation(page, [24, 50, 7]);
  await expect(picks(page)).toHaveCount(2);
  const values = card(page)
    .locator("dd")
    .filter({ hasNot: page.getByRole("button") });
  await expect(values).toHaveCount(2);
  const distance = (await values.first().textContent()) ?? "";
  const [millimetres, unit] = distance.split(" ");
  // Real pointer events quantize screen coordinates to pixels, unlike the exact picker unit tests.
  expect(Number(millimetres)).toBeCloseTo(24.19, 0);
  expect(unit).toBe("mm");
  await expect(values.last()).toHaveText("26.57°");
  await card(page).getByRole("button", { name: "Copy point distance" }).click();
  await expect(card(page).getByRole("status")).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(distance);
  await card(page).getByRole("button", { name: "Copy plane angle" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("26.57°");
  expect(
    await view(page).evaluate(
      (element: ViewportView, old) => element.bodies === old.bodies && element.camera === old.camera,
      snapshot,
    ),
  ).toBe(true);
  await expect(page.getByRole("button", { name: "Plate 01", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("listitem").getByText("Ramp", { exact: true })).toBeVisible();
  expect(writes).toEqual([]);
});

test("clear, Escape, and switching plates discard temporary picks", async ({ page }) => {
  await toggle(page).click();
  await clickLocation(page, [24, 26, 4]);
  await expect(picks(page)).toHaveCount(1);
  await view(page).getByRole("button", { name: "Clear measured points" }).click();
  await expect(picks(page)).toHaveCount(0);
  await clickLocation(page, [24, 26, 4]);
  await page.keyboard.press("Escape");
  await expect(card(page)).toHaveCount(0);
  await expect(toggle(page)).toBeFocused();
  await toggle(page).click();
  await clickLocation(page, [24, 26, 4]);
  await expect(picks(page)).toHaveCount(1);
  await page.getByRole("button", { name: "Plate 02", exact: true }).click();
  await expect(card(page)).toHaveCount(0);
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
  await expect(toggle(page)).toBeEnabled();
  await toggle(page).click();
  await expect(card(page)).toBeVisible();
  await expect(picks(page)).toHaveCount(0);
  await view(page).getByRole("button", { name: "Close Measure" }).click();
  await expect(toggle(page)).toBeFocused();
  await expect(card(page)).toHaveCount(0);
});

test("face and edge modes measure mesh features, not tessellation diagonals or click locations", async ({
  page,
  context,
}, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await toggle(page).click();
  const kind = view(page).getByRole("combobox", { name: "Measure pick type" });

  await kind.selectOption("face");
  await clickLocation(page, [24, 26, 4]);
  await expect(card(page).getByText("576.00 mm²", { exact: true })).toBeVisible();
  await info.attach("Measured planar face", { body: await page.screenshot(), contentType: "image/png" });
  await clickLocation(page, [24, 50, 7]);
  await expect(card(page).getByText("Shortest distance", { exact: true })).toBeVisible();
  await expect(card(page).getByText("0.00 mm", { exact: true })).toBeVisible();
  await expect(card(page).getByText("26.57°", { exact: true })).toBeVisible();

  await expect(card(page).getByText(/Approximate/)).toBeVisible();
  await view(page).getByRole("button", { name: "Clear measured points" }).click();
  await kind.selectOption("edge");
  await clickLocation(page, [18, 32, 4]);
  await expect(picks(page)).toHaveCount(0);
  await expect(card(page).getByText(/No visible mesh edge/)).toBeVisible();
  await clickLocation(page, [18, 20.5, 4]);
  await expect(card(page).getByText("24.00 mm", { exact: true })).toBeVisible();
  await info.attach("Measured mesh edge", { body: await page.screenshot(), contentType: "image/png" });
  await card(page).getByRole("button", { name: "Copy length" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("24.00 mm");

  await kind.selectOption("face");
  await clickLocation(page, [24, 50, 7]);
  await expect(card(page).getByText("Shortest distance", { exact: true })).toBeVisible();
  await expect(card(page).getByText("24.00 mm", { exact: true })).toBeVisible();
  await expect(card(page).getByText("Plane angle", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Plate 01", exact: true })).toHaveAttribute("aria-pressed", "true");
});
