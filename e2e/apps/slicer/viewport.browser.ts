import { expect, type Page, test } from "@playwright/test";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";

const plate = (page: Page) => page.locator("viewport-view");
const canvas = (page: Page) => plate(page).locator("canvas");
const camera = (page: Page) => plate(page).evaluate((view: ViewportView) => view.camera);

/** Closed, curved shell in binary STL; independent of the drawing implementation. */
function shell(rings: number, sides: number) {
  const count = rings * sides * 2;
  const data = Buffer.alloc(84 + count * 50);
  data.writeUInt32LE(count, 80);
  function point(ring: number, side: number) {
    const angle = (ring / rings) * 2 * Math.PI;
    const sweep = (side / sides) * 2 * Math.PI;
    const tube = 7 + Math.cos(7 * angle);
    const outer = 25 + tube * Math.cos(sweep);
    return [outer * Math.cos(angle), outer * Math.sin(angle), tube * Math.sin(sweep) + 8];
  }
  let offset = 84;
  for (let i = 0; i < rings; i++) {
    for (let j = 0; j < sides; j++) {
      const a = point(i, j);
      const b = point(i + 1, j);
      const c = point(i + 1, j + 1);
      const d = point(i, j + 1);
      for (const triangle of [
        [...a, ...b, ...c],
        [...a, ...c, ...d],
      ]) {
        for (const [index, value] of triangle.entries()) data.writeFloatLE(value, offset + 12 + 4 * index);
        offset += 50;
      }
    }
  }
  return data;
}

async function open(page: Page, buffer = shell(32, 16)) {
  await page.route("**/api/session/permissions", (route) => route.fulfill({ json: { role: "guest" } }));
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles({ name: "Collar.stl", buffer, mimeType: "model/stl" });
  await expect(canvas(page)).toBeVisible();
  await expect.poll(() => plate(page).evaluate((view: ViewportView) => view.bodies.length)).toBe(3);
}

for (const profile of [
  { width: 1140, height: 960, colorScheme: "light" },
  { width: 956, height: 720, colorScheme: "dark" },
] as const) {
  test(`plate panels, camera framing and focus at ${profile.width} in ${profile.colorScheme}`, async ({
    page,
  }, info) => {
    await page.setViewportSize(profile);
    await page.emulateMedia({ colorScheme: profile.colorScheme });
    await open(page);
    const parts = page.getByRole("region", { name: "Plates and parts" });
    const settings = page.getByRole("region", { name: "Settings", exact: true });
    await expect(parts).toBeVisible();
    if (profile.colorScheme === "light") await expect(settings).toBeVisible();
    else await expect(settings).toHaveCount(0);

    await canvas(page).focus();
    const framed = await camera(page);
    const start = await canvas(page).screenshot();
    await canvas(page).press("ArrowRight");
    expect((await canvas(page).screenshot()).equals(start)).toBe(false);
    await expect(page.locator("slicer-page")).not.toHaveAttribute("data-moving");
    const box = await canvas(page).boundingBox();
    if (!box) throw new Error("Missing canvas geometry");
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.53);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.5 + 60, box.y + box.height * 0.53, { steps: 3 });
    await expect(parts).toHaveCSS("opacity", "0.1");
    await page.mouse.up();
    await expect(parts).toHaveCSS("opacity", "1");

    await page.keyboard.press("Shift+H");
    await expect(parts).toHaveCount(0);
    await expect(settings).toHaveCount(0);
    await page.keyboard.press("Shift+H");
    await expect(parts).toBeVisible();
    await canvas(page).press("]");
    const toggle = page.getByRole("button", { name: /settings$/ });
    await expect(toggle).toBeFocused();
    if (profile.colorScheme === "dark") {
      await expect(parts).toHaveCount(0);
      await expect(settings).toBeVisible();
    } else await expect(settings).toHaveCount(0);
    await page.getByRole("button", { name: "Fit" }).click();
    expect((await camera(page)).offset).not.toEqual(framed.offset);
    await page.getByRole("button", { name: "Reset" }).click();
    expect((await camera(page)).angles).toEqual(framed.angles);
    const image = info.outputPath(`slicer-${profile.width}-${profile.colorScheme}.png`);
    await page.screenshot({ path: image });
    await info.attach("Slicer with a real plate", { path: image, contentType: "image/png" });
  });
}

test("opening a model is independent of WebGL availability", async ({ page }) => {
  await page.addInitScript(() => {
    const context = HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      value(this: HTMLCanvasElement, mode: string, ...options: unknown[]) {
        return mode === "webgl2" ? null : Reflect.apply(context, this, [mode, ...options]);
      },
    });
  });
  await open(page);
  await expect(plate(page).getByRole("status")).toHaveText("3D preview is unavailable.");
  await expect(page.getByRole("listitem").getByText("Collar.stl")).toBeVisible();
  await page.getByRole("button", { name: "Open…" }).click();
  await expect(page.getByRole("button", { name: "From this device" })).toBeVisible();
});

test("a curved STL with 196,608 facets can be turned without another model request", async ({ page }, info) => {
  await open(page, shell(384, 256));
  const view = plate(page);
  const evidence = await view.evaluate(async (element: ViewportView) => {
    const canvas = element.querySelector("canvas");
    const geometry = element.bodies.find(({ id }) => id === "stl:0")?.geometry;
    if (!canvas || !geometry) throw new Error("Missing the large model");
    const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
    const before = element.camera;
    let last = await frame();
    const intervals: number[] = [];
    for (let i = 0; i < 12; i++) {
      canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
      const next = await frame();
      intervals.push(next - last);
      last = next;
    }
    return {
      rotated: before !== element.camera,
      sameGeometry: geometry === element.bodies[0]?.geometry,
      triangles: geometry.points.length / 9,
      intervals,
    };
  });
  expect(evidence).toMatchObject({ rotated: true, sameGeometry: true, triangles: 196_608 });
  await expect(view.getByRole("status")).toHaveCount(0);
  await info.attach("orbit frame callbacks", { body: JSON.stringify(evidence), contentType: "application/json" });
  console.log(JSON.stringify(evidence));
});
