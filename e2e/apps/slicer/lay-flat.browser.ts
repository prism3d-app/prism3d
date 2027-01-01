import { expect, type Page, test } from "@playwright/test";
import { strToU8, zipSync } from "fflate";
import type { Transform, Vector } from "../../../shared/web/src/viewport";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { userSession } from "../session";
import { leavePage, openPage, watchVisits } from "../visits";

// A closed ramp with a two-triangle roof at z = 10 + 3x/4. From Top, the
// roof occludes the horizontal underside: seating the far hit cannot pass.
const RAMP: readonly Vector[] = [
  [0, 0, 0],
  [60, 0, 0],
  [60, 60, 0],
  [0, 60, 0],
  [0, 0, 10],
  [60, 0, 55],
  [60, 60, 55],
  [0, 60, 10],
];
const FACES = [
  [0, 2, 1],
  [0, 3, 2],
  [4, 5, 6],
  [4, 6, 7],
  [0, 1, 5],
  [0, 5, 4],
  [1, 2, 6],
  [1, 6, 5],
  [2, 3, 7],
  [2, 7, 6],
  [3, 0, 4],
  [3, 4, 7],
];
const RAMP_BODY = "3mf:0:0";
const SECOND_LEAF = "3mf:0:1";
const SPARE_BODY = "3mf:1:0";
const ROOF_PICK: Vector = [24, 30, 28];
const DENSE_DIVISIONS = 128;

function* subdivide([a, b, c]: readonly number[]) {
  const first = RAMP[a ?? -1];
  const second = RAMP[b ?? -1];
  const third = RAMP[c ?? -1];
  if (!first || !second || !third) throw new Error("Missing ramp vertex");
  const point = (u: number, v: number) =>
    first.map((x, i) => 32 + x + (u * ((second[i] ?? 0) - x) + v * ((third[i] ?? 0) - x)) / DENSE_DIVISIONS);
  for (let u = 0; u < DENSE_DIVISIONS; u++) {
    for (let v = 0; v < DENSE_DIVISIONS - u; v++) {
      yield [...point(u, v), ...point(u + 1, v), ...point(u, v + 1)];
      if (u + v + 1 < DENSE_DIVISIONS) yield [...point(u + 1, v), ...point(u + 1, v + 1), ...point(u, v + 1)];
    }
  }
}

/** A planar roof on a closed 196,608-facet STL. Dyadic subdivision keeps
 * vertices shared by the original triangles bit-identical. */
function denseRamp() {
  const count = FACES.length * DENSE_DIVISIONS ** 2;
  const buffer = Buffer.alloc(84 + count * 50);
  buffer.writeUInt32LE(count, 80);
  let offset = 84;
  for (const face of FACES) {
    for (const facet of subdivide(face)) {
      facet.forEach((x, i) => {
        buffer.writeFloatLE(x, offset + 12 + i * 4);
      });
      offset += 50;
    }
  }
  return { name: "Dense ramp.stl", mimeType: "model/stl", buffer };
}

function rampFile(assembly: boolean) {
  const vertices = RAMP.map(([x, y, z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`).join("");
  const faces = FACES.map(([a, b, c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`).join("");
  // The smaller leaf sits wholly below the large roof's plane. Its own roof
  // is not a support plane: the large leaf is above it and the small leaf below.
  const components = `<object id="2" name="Mirrored ramp"><components>
    <component objectid="1"/>
    <component objectid="1" transform="0.25 0 0 0 0.25 0 0 0 0.25 72 20 0"/>
    </components></object>
    <object id="3" name="Spare"><components><component objectid="1"/></components></object>`;
  const items = assembly
    ? `<item objectid="2" transform="-1 0 0 0 1 0 0 0 1 100 30 0"/>
       <item objectid="3" transform="0.4 0 0 0 0.4 0 0 0 0.4 92 93 0"/>`
    : `<item objectid="1" transform="1 0 0 0 1 0 0 0 1 30 30 0"/>`;
  return {
    name: "Ramps.3mf",
    mimeType: "model/3mf",
    buffer: Buffer.from(
      zipSync({
        "[Content_Types].xml": strToU8(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`),
        "_rels/.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/main.model"/></Relationships>`),
        "3D/main.model": strToU8(`<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
        <resources><object id="1" name="Ramp"><mesh><vertices>${vertices}</vertices><triangles>${faces}</triangles>
        </mesh></object>${assembly ? components : ""}</resources><build>${items}</build></model>`),
        "Metadata/project_settings.config": strToU8(
          JSON.stringify({ printable_area: ["0x0", "120x0", "120x120", "0x120"] }),
        ),
      }),
    ),
  };
}

const view = (page: Page) => page.locator("viewport-view");
const canvas = (page: Page) => view(page).getByLabel("3D plate", { exact: true });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const picker = (page: Page) => page.getByRole("region", { name: "Lay on Face", exact: true });
const start = (page: Page) =>
  page.getByRole("group", { name: "Part placement" }).getByRole("button", { name: "Lay on Face", exact: true });
const confirm = (page: Page) => picker(page).getByRole("button", { name: "Lay on face", exact: true });
const activeConfirm = (page: Page) =>
  picker(page).getByRole("button", { name: "Lay on face", exact: true, disabled: false });

function placement(page: Page, id = RAMP_BODY) {
  return view(page).evaluate(
    (element: ViewportView, id) => element.bodies.find((body) => body.id === id)?.transform,
    id,
  );
}

async function getPlacement(page: Page, id = RAMP_BODY) {
  const transform = await placement(page, id);
  if (!transform) throw new Error(`No placement for ${id}`);
  return transform;
}

// Read the rendered affine placement, but keep the assertions independent of Lay on Face's calculation.
function placed(point: Vector, [x, y, z, origin]: Transform): Vector {
  const at = (axis: 0 | 1 | 2) => origin[axis] + point[0] * x[axis] + point[1] * y[axis] + point[2] * z[axis];
  return [at(0), at(1), at(2)];
}

async function expectSeatedRamp(page: Page) {
  // Below the roof, normal distances to its plane are 4/5 of the vertical gaps.
  await expect
    .poll(async () => {
      const transform = await getPlacement(page);
      return RAMP.map((vertex) => placed(vertex, transform)[2]);
    })
    .toEqual([8, 44, 44, 8, 0, 0, 0, 0].map((height) => expect.closeTo(height, 4)));
}

async function clickModel(page: Page, world: Vector) {
  const point = await canvas(page).evaluate((canvas, location) => {
    const sight = canvas.closest<ViewportView>("viewport-view")?.sight;
    if (!sight) throw new Error("No plate projection");
    const [x, y] = sight.place(location);
    const { left, top } = canvas.getBoundingClientRect();
    const point = { x: left + x, y: top + y };
    if (document.elementFromPoint(point.x, point.y) !== canvas) {
      throw new Error("The roof interior is not on the exposed canvas");
    }
    return point;
  }, world);
  await page.mouse.click(point.x, point.y);
}

async function clickRoof(page: Page, id = RAMP_BODY) {
  const world = placed(ROOF_PICK, await getPlacement(page, id));
  await clickModel(page, world);
  return world;
}

async function openRamp(page: Page, assembly = false) {
  await page.getByLabel("Device file").setInputFiles(rampFile(assembly));
  await button(page, "Plates & parts").click();
  const row = button(page, assembly ? "Select Mirrored ramp" : "Select Ramp");
  await row.click();
  await expect(row).toHaveAttribute("aria-pressed", "true");
  await expect(canvas(page)).toBeVisible();
  await expect.poll(async () => (await placement(page))?.[3]).toEqual(assembly ? [100, 30, 0] : [30, 30, 0]);
  await view(page).getByRole("button", { name: "Views", exact: true }).click();
  await view(page).getByRole("button", { name: "Top", exact: true }).click();
  await view(page).getByRole("button", { name: "Fit", exact: true }).click();
}

test.use({ viewport: { width: 1440, height: 960 }, colorScheme: "light", reducedMotion: "reduce" });

test.beforeEach(async ({ page }) => {
  await userSession(page);
  await watchVisits(page);
  await page.goto("/workspace/slicer");
});

test("a pointer pick seats the nearest oblique roof and keeps the picked location in plate XY", async ({
  page,
}, info) => {
  await openRamp(page);
  await start(page).click();
  await expect(picker(page)).toBeVisible();
  await expect(activeConfirm(page)).toHaveCount(0);
  const [x, y] = await clickRoof(page);
  await expect(confirm(page)).toBeEnabled();
  await expect(button(page, "Undo")).toBeDisabled();
  await info.attach("Selected face", { body: await page.screenshot(), contentType: "image/png" });
  await confirm(page).click();
  await expect(picker(page)).toBeHidden();
  await expectSeatedRamp(page);
  const anchor = placed(ROOF_PICK, await getPlacement(page));
  // Pointer events round to screen pixels. Test the pick's XY within half a millimetre.
  expect(Math.hypot(anchor[0] - x, anchor[1] - y)).toBeLessThan(0.5);
});

test("accepting Lay on Face keeps the toolbar above the canvas when a shared-browser notice appears", async ({
  page,
}) => {
  await userSession(page, "maker", "shared");
  await page.reload();
  await openRamp(page);
  const toolbar = page.getByRole("group", { name: "Plate tools", exact: true });
  const before = await toolbar.boundingBox();
  if (!before) throw new Error("Missing toolbar");
  await start(page).click();
  await clickRoof(page);
  await confirm(page).click();
  const notice = page.getByText("Changes are only in this tab", { exact: true });
  await expect(notice).toBeVisible();
  await expectSeatedRamp(page);
  await expect
    .poll(async () => {
      const banner = await notice.boundingBox();
      const tools = await toolbar.boundingBox();
      if (!banner || !tools) throw new Error("Missing toolbar or notice");
      return Math.max(banner.height, tools.y - before.y);
    })
    .toBeLessThan(70);
  await expect(toolbar.getByRole("button", { name: "Lay on Face", exact: true }).locator("svg")).toBeVisible();
});

test("placement icons are visible and folded controls appear only while More is open", async ({ page }) => {
  await openRamp(page);
  const placement = page.getByRole("group", { name: "Part placement", exact: true });
  for (const name of ["Select", "Move", "Rotate", "Scale", "Lay on Face", "Arrange", "Duplicate…"]) {
    await expect(placement.getByRole("button", { name, exact: true }).locator("svg")).toBeVisible();
  }
  const reduce = placement.locator("[data-reduce-supports]");
  const menu = placement.locator("[data-placement-menu]");
  const more = placement.getByRole("button", { name: "More", exact: true });
  await expect(reduce).toBeHidden();
  await expect(menu).toBeHidden();
  await more.click();
  await expect(reduce).toBeVisible();
  await expect(reduce.locator("svg")).toBeVisible();
  await more.press("Escape");
  await expect(reduce).toBeHidden();
  await expect(menu).toBeHidden();

  await page.setViewportSize({ width: 768, height: 960 });
  await expect(placement.getByRole("button", { name: "Move", exact: true })).toHaveAttribute("title", "Move");
  await expect(placement.getByRole("button", { name: "Move", exact: true }).locator("svg")).toBeVisible();
  await expect(more).toBeHidden();
});

test("Lay flat can select and confirm the actual roof of a dense STL", async ({ page }) => {
  await page.getByLabel("Device file").setInputFiles(denseRamp());
  await button(page, "Plates & parts").click();
  await expect(button(page, "Select Dense ramp.stl")).toBeEnabled();
  await view(page).getByRole("button", { name: "Views", exact: true }).click();
  await view(page).getByRole("button", { name: "Top", exact: true }).click();
  await view(page).getByRole("button", { name: "Fit", exact: true }).click();
  await start(page).click();
  await expect(picker(page)).toBeVisible();
  await clickModel(page, [56.04, 62.07, 60.03]);
  await expect(activeConfirm(page)).toBeEnabled();
  await expect(button(page, "Undo")).toBeDisabled();
  await confirm(page).click();
  await expect(button(page, "Undo")).toBeEnabled();
  await expect
    .poll(async () => {
      const transform = await placement(page, "stl:0");
      return transform && RAMP.slice(4).map(([x, y, z]) => placed([x + 32, y + 32, z + 32], transform)[2]);
    })
    .toEqual([0, 0, 0, 0].map((z) => expect.closeTo(z, 3)));
});

test("Lay flat moves both leaves of a locked, mirrored part on a locked plate", async ({ page }) => {
  await openRamp(page, true);
  const spare = await getPlacement(page, SPARE_BODY);
  await button(page, "Plate 01 actions").press("Enter");
  await page
    .getByRole("menu", { name: "Plate 01 actions", exact: true })
    .getByRole("menuitem", { name: "Lock", exact: true })
    .press("Enter");
  await expect(button(page, "Plate 01")).toHaveAccessibleDescription("Locked");
  const partActions = "Actions for Mirrored ramp";
  const part = button(page, "Select Mirrored ramp");
  await button(page, partActions).press("Enter");
  await page
    .getByRole("menu", { name: partActions })
    .getByRole("menuitem", { name: "Lock", exact: true })
    .press("Enter");
  await expect(part).toHaveAccessibleDescription("Locked");
  await start(page).click();
  await expect(picker(page)).toBeVisible();
  await clickRoof(page);
  await confirm(page).click();
  await expect(picker(page)).toBeHidden();
  await expectSeatedRamp(page);
  await expect
    .poll(async () => {
      const leaf = await getPlacement(page, SECOND_LEAF);
      return RAMP.slice(4).map((vertex) => placed(vertex, leaf)[2]);
    })
    .toEqual([49.2, 49.2, 49.2, 49.2].map((height) => expect.closeTo(height, 4)));
  const [[xx, xy, xz], [yx, yy, yz], [zx, zy, zz], [x, y, z]] = await getPlacement(page);
  expect(xx * (yy * zz - yz * zy) - xy * (yx * zz - yz * zx) + xz * (yx * zy - yy * zx)).toBeCloseTo(-1, 4);
  const [leafX, leafY, leafZ] = (await getPlacement(page, SECOND_LEAF))[3];
  expect([leafX - x, leafY - y, leafZ - z]).toEqual([57.6, 20, 43.2].map((offset) => expect.closeTo(offset, 4)));
  expect(await placement(page, SPARE_BODY)).toEqual(spare);
  await expect(part).toHaveAccessibleDescription("Locked");
  await expect(button(page, "Plate 01")).toHaveAccessibleDescription("Locked");
});

test("a face that cannot support the whole occurrence is refused, then Choose again lets a valid face seat it", async ({
  page,
}) => {
  await openRamp(page, true);
  const original = await getPlacement(page);
  const leaf = await getPlacement(page, SECOND_LEAF);
  await start(page).click();
  await expect(picker(page)).toBeVisible();
  await picker(page).getByRole("radio", { name: "Triangular facet", exact: true }).check();
  await clickRoof(page, SECOND_LEAF);
  const retry = picker(page).getByRole("button", { name: "Choose again", exact: true });
  await expect(retry).toBeVisible();
  await expect(activeConfirm(page)).toHaveCount(0);
  await expect(button(page, "Undo")).toBeDisabled();
  expect(await placement(page)).toEqual(original);
  expect(await placement(page, SECOND_LEAF)).toEqual(leaf);

  await retry.click();
  await expect(retry).toBeHidden();
  await expect(activeConfirm(page)).toHaveCount(0);
  await clickRoof(page);
  await confirm(page).click();
  await expectSeatedRamp(page);
});

for (const dismiss of ["Escape", "Cancel"]) {
  test(`${dismiss} discards a selected face without adding an undo entry`, async ({ page }) => {
    await openRamp(page);
    const before = await getPlacement(page);
    await start(page).click();
    await expect(picker(page)).toBeVisible();
    await clickRoof(page);
    await expect(confirm(page)).toBeEnabled();
    if (dismiss === "Escape") await page.keyboard.press("Escape");
    else await picker(page).getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(picker(page)).toBeHidden();
    await expect.poll(() => placement(page)).toEqual(before);
    await expect(button(page, "Undo")).toBeDisabled();
    await start(page).click();
    await expect(picker(page)).toBeVisible();
    await expect(activeConfirm(page)).toHaveCount(0);
  });
}

test("switching plates discards a staged face instead of applying it to either plate", async ({ page }) => {
  await openRamp(page);
  const before = await getPlacement(page);
  await button(page, "Add plate").click();
  await button(page, "Plate 01").click();
  await expect.poll(() => placement(page)).toEqual(before);
  await button(page, "Select Ramp").click();
  await start(page).click();
  await expect(picker(page)).toBeVisible();
  await clickRoof(page);
  await expect(confirm(page)).toBeEnabled();
  const other = button(page, "Plate 02");
  await other.click();
  await expect(other).toHaveAttribute("aria-pressed", "true");
  await expect(picker(page)).toBeHidden();
  await expect(page.getByRole("list", { name: "Parts on plate 02" }).getByRole("listitem")).toHaveCount(0);
  await button(page, "Plate 01").click();
  await expect.poll(() => placement(page)).toEqual(before);
  // Only the earlier Add plate command belongs in history.
  await button(page, "Undo").click();
  await expect(other).toHaveCount(0);
  await expect(button(page, "Undo")).toBeDisabled();
});

test("undoing a placement expires a staged face on the same plate", async ({ page }) => {
  await openRamp(page);
  const before = await getPlacement(page);
  const previousGeometry = await view(page).evaluateHandle((element: ViewportView) => element.bodies[0]?.geometry);
  await button(page, "Move").click();
  await canvas(page).press("ArrowRight");
  await expect.poll(() => placement(page)).not.toEqual(before);
  await expect
    .poll(() =>
      view(page).evaluate(
        (element: ViewportView, original) => element.bodies[0]?.geometry !== original,
        previousGeometry,
      ),
    )
    .toBe(true);
  await start(page).click();
  await clickRoof(page);
  await expect(confirm(page)).toBeEnabled();
  await button(page, "Undo").click();
  await expect(picker(page).getByRole("button", { name: "Choose again" })).toBeFocused();
  await expect(activeConfirm(page)).toHaveCount(0);
  await expect.poll(() => placement(page)).toEqual(before);
  await expect(button(page, "Undo")).toBeDisabled();
  await expect(button(page, "Redo")).toBeEnabled();
});

function cylinderFile() {
  const sections = 120;
  const vertex = (i: number, z: number): Vector => {
    const angle = (2 * Math.PI * (i % sections)) / sections;
    return [32 + 24 * Math.cos(angle), 32 + 24 * Math.sin(angle), z];
  };
  const triangles = Array.from({ length: sections }, (_, i): Vector[][] => {
    const a = vertex(i, 0);
    const b = vertex(i + 1, 0);
    const c = vertex(i, 24);
    const d = vertex(i + 1, 24);
    return [
      [a, b, d],
      [a, d, c],
      [[32, 32, 0], b, a],
      [[32, 32, 24], c, d],
    ];
  }).flat();
  const facets = triangles.map(
    (points) =>
      `facet normal 0 0 0\nouter loop\n${points.map((p) => `vertex ${p.join(" ")}`).join("\n")}\nendloop\nendfacet`,
  );
  return {
    name: "Cylinder.stl",
    mimeType: "model/stl",
    buffer: Buffer.from(`solid cylinder\n${facets.join("\n")}\nendsolid`),
  };
}

test("a faceted curved wall seats on the hull face under the pointer", async ({ page }, info) => {
  await page.getByLabel("Device file").setInputFiles(cylinderFile());
  await expect(start(page)).toBeVisible();
  await view(page).getByRole("button", { name: "Views", exact: true }).click();
  await view(page).getByRole("button", { name: "Front", exact: true }).click();
  await view(page).getByRole("button", { name: "Fit", exact: true }).click();
  await start(page).click();
  const before = await placement(page, "stl:0");
  await clickModel(page, [34, 8, 12]);
  await expect(confirm(page)).toBeEnabled();
  await expect(button(page, "Undo")).toBeDisabled();
  await info.attach("Curved wall face", { body: await page.screenshot(), contentType: "image/png" });
  await confirm(page).click();
  await expect(button(page, "Undo")).toBeEnabled();
  const sections = 120;
  const wall = (i: number, z: number): Vector => {
    const angle = (2 * Math.PI * (i % sections)) / sections;
    return [32 + 24 * Math.cos(angle), 32 + 24 * Math.sin(angle), z];
  };
  const selected = [wall(91, 0), wall(92, 0), wall(91, 24), wall(92, 24)];
  await expect
    .poll(async () => {
      const transform = await placement(page, "stl:0");
      if (!transform || transform === before) return false;
      const seated = selected.map((point) => placed(point, transform)[2]);
      const ring = Array.from({ length: sections }, (_, i) => [wall(i, 0), wall(i, 24)]).flat();
      const heights = ring.map((point) => placed(point, transform)[2]);
      return Math.max(...seated.map(Math.abs)) < 1e-3 && heights.every((height) => height >= -1e-3);
    })
    .toBe(true);
});

test("keyboard face selection creates one undo step and the redone placement survives an in-session reopen", async ({
  page,
}) => {
  await openRamp(page);
  const before = await getPlacement(page);
  await start(page).press("Enter");
  await expect(picker(page)).toBeVisible();
  // Activating the tool may focus the canvas; otherwise reach it by ordinary Tab navigation.
  for (let tabs = 0; tabs < 12 && !(await canvas(page).evaluate((element) => element.matches(":focus"))); tabs++) {
    await page.keyboard.press("Tab");
  }
  await expect(canvas(page)).toBeFocused();
  const camera = await view(page).evaluate((element: ViewportView) => element.camera);
  const cursor = page.locator("[data-lay-flat-cursor]");
  await page.keyboard.press("ArrowRight");
  await expect(cursor).toBeVisible();
  const first = await cursor.boundingBox();
  if (!first) throw new Error("No visible keyboard pick cursor");
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await cursor.boundingBox())?.x).toBeGreaterThan(first.x);
  expect(await view(page).evaluate((element: ViewportView) => element.camera)).toEqual(camera);
  await expect(activeConfirm(page)).toHaveCount(0);
  await page.keyboard.press("Space");
  await expect(confirm(page)).toBeEnabled();
  await expect(button(page, "Undo")).toBeDisabled();
  await page.keyboard.press("Enter");
  await expect(picker(page)).toBeHidden();
  await expectSeatedRamp(page);
  const seated = await getPlacement(page);

  await button(page, "Undo").click();
  await expect.poll(() => placement(page)).toEqual(before);
  await expect(button(page, "Undo")).toBeDisabled();
  await button(page, "Redo").click();
  await expect.poll(() => placement(page)).toEqual(seated);
  await expect(button(page, "Redo")).toBeDisabled();

  await leavePage(page);
  await expect(view(page)).toHaveCount(0);
  await openPage(page);
  await expect(canvas(page)).toBeVisible();
  await expect(button(page, "Select Ramp")).toBeVisible();
  await expect.poll(() => placement(page)).toEqual(seated);
  await expect(picker(page)).toBeHidden();
});
