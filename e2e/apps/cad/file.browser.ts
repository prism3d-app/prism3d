import { expect, type Page, test } from "@playwright/test";
import type { Design } from "../../../apps/cad/web/src/design/design";
import { writePackage } from "../../../apps/cad/web/src/package/package";

test.beforeEach(async ({ page }) => {
  await page.route("**/api/session/permissions", (route) => route.fulfill({ json: { role: "guest" } }));
});

const wall = { id: "p_wall", name: "wall", kind: "length", value: "2 mm", note: "" } as const;
const sized: Design = { units: "mm", parameters: [wall], steps: [], bodies: [] };
const holes = { id: "s_holes", type: "future-holes", version: 1, name: "Screw holes", enabled: true } as const;
const newer: Design = { ...sized, steps: [{ ...holes, madeBy: "person", input: {} }] };

async function cadFile(name: string, design: Design) {
  const file = await writePackage({ design });
  if (!file) throw new Error("The design is too large");
  return { name, mimeType: "application/zip", buffer: Buffer.from(await file.arrayBuffer()) };
}

async function choose(page: Page, button: string, file: Awaited<ReturnType<typeof cadFile>>) {
  const picker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: button }).click();
  await (await picker).setFiles(file);
}

/** Everything the page and its workers ask for from now on. */
function requests(page: Page) {
  const asked: string[] = [];
  page.context().on("request", (request) => asked.push(new URL(request.url()).pathname));
  return () => asked.filter((path) => path.endsWith(".wasm") || path.includes("worker"));
}

test("a design file from this device opens in the editor", async ({ page }) => {
  await page.goto("/workspace/cad");
  await choose(page, "From this device", await cadFile("Sensor case.cad", sized));
  await expect(page.getByText("Sensor case", { exact: true })).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: "wall" })).toContainText("2 mm");
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("note")).toHaveCount(0);
});

test("a damaged file says so, and another can be chosen", async ({ page }) => {
  await page.goto("/workspace/cad");
  const file = await cadFile("Sensor case.cad", sized);
  await choose(page, "From this device", { ...file, buffer: file.buffer.subarray(0, 60) });
  await expect(page.getByRole("alert")).toContainText("Sensor case.cad can’t be opened.");
  await expect(page.getByRole("alert")).toContainText("damaged");
  await expect(page.getByRole("button", { name: "Choose another file" })).toBeFocused();
  await choose(page, "Choose another file", file);
  await expect(page.getByText("Sensor case", { exact: true })).toBeVisible();
});

for (const width of [1140, 956]) {
  test(`a design that needs a newer version is for viewing only, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    const loaded = requests(page);
    await page.goto("/workspace/cad");
    await choose(page, "From this device", await cadFile("Sensor case.cad", newer));
    const note = page.getByRole("note");
    await expect(note).toContainText("Screw holes");
    await expect(page.getByText("View only", { exact: true })).toBeVisible();
    expect(loaded().filter((path) => path.endsWith(".wasm"))).toEqual([]);
    const panel = await page.getByRole("complementary", { name: "Steps" }).boundingBox();
    const box = await note.boundingBox();
    if (!panel || !box) throw new Error("Missing the panel or the note");
    expect(box.x).toBeGreaterThanOrEqual(panel.x + panel.width);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
  });
}

test("a browser that cannot run CAD says so and loads no engine", async ({ page }) => {
  const loaded = requests(page);
  await page.addInitScript(() => {
    WebAssembly.validate = () => false;
  });
  await page.goto("/workspace/cad");
  await expect(page.getByRole("heading", { name: "This browser can’t run CAD." })).toBeVisible();
  await expect(page.getByRole("link", { name: "Go to Library" })).toHaveAttribute("href", "/workspace/library");
  await expect(page.getByRole("button")).toHaveCount(0);
  expect(loaded()).toEqual([]);
});
