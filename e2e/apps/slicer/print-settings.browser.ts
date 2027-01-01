import { createHash } from "node:crypto";
import { test as base, expect, type JSHandle, type Page } from "@playwright/test";
import { parseToolpath } from "../../../apps/slicer/web/src/toolpath/parse";
import { stockOrcaModels } from "../../slicer-orca-model";
import type { mount } from "./print-settings";

type Editor = JSHandle<Awaited<ReturnType<typeof mount>>>;
const name = `${"Threaded-collar-".repeat(9)}calibration-block.stl`;
const test = base.extend<{ editor: Editor }>({
  editor: async ({ page }, use) => {
    const [block] = stockOrcaModels();
    if (!block) throw new Error("Missing block STL");
    await page.goto("/.isolated-ready");
    await page.setContent("<!doctype html><html lang='en'><body></body></html>");
    const editor = await page.evaluateHandle(
      async ({ name, bytes }) => {
        const path = "/slicer/print-settings.ts";
        const fixture: typeof import("./print-settings") = await import(path);
        return fixture.mount(name, bytes);
      },
      { name, bytes: Array.from(block.buffer) },
    );
    try {
      await expect.poll(() => editor.evaluate((host) => host.ready())).toBe("ready");
      await button(page, "Review print settings").click();
      await expect(button(page, "Wall loops")).toBeEnabled();
      await use(editor);
    } finally {
      await editor.evaluate((host) => host.close());
      await editor.dispose();
    }
  },
});

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const loops = (page: Page) => page.getByRole("dialog").getByRole("spinbutton", { name: "Wall loops" });

async function setWalls(page: Page, before: number, value: number) {
  await button(page, "Wall loops").press("Enter");
  await expect(loops(page)).toHaveValue(String(before));
  await loops(page).fill(String(value));
  await button(page, "Apply").press("Enter");
  await expect(loops(page)).toBeHidden();
}

// Independently known centrelines for a 10 × 8 mm box at (33, 27).
const rectangles = [
  [33.2, 27.2, 42.8, 34.8],
  [33.6, 27.6, 42.4, 34.4],
  [34, 28, 42, 34],
  [34.4, 28.4, 41.6, 33.6],
  [34.8, 28.8, 41.2, 33.2],
] as const;

function checkDeposits(bytes: Uint8Array, count: number) {
  const parsed = parseToolpath(bytes);
  if (parsed.status !== "toolpath") throw new Error(parsed.status);
  expect(parsed.path.heights).toEqual(new Float64Array([0.2]));
  expect(parsed.path.lines.map(({ purpose, ends }) => [purpose, ...ends])).toEqual([
    ["outer", 4],
    ["inner", 4 * (count - 1)],
  ]);
  // Compare both ends of every deposited segment. Travels, repeated outlines,
  // missing closures and comments announcing a wall cannot pass as extra paths.
  const actual = parsed.path.lines.flatMap(({ points }) => Array.from(points));
  const expected = rectangles.slice(0, count).flatMap(([left, bottom, right, top]) => {
    const a = [left, bottom, 0.2];
    const b = [right, bottom, 0.2];
    const c = [right, top, 0.2];
    const d = [left, top, 0.2];
    return [...a, ...b, ...b, ...c, ...c, ...d, ...d, ...a];
  });
  expect(new Float32Array(actual)).toEqual(new Float32Array(expected));
}

async function checkSlice(editor: Editor, walls: number, source: "profile" | "global" | "plate") {
  await expect.poll(() => editor.evaluate((host) => host.state())).toEqual({ status: "idle" });
  const { bytes, effective, reviewed, result } = await editor.evaluate((host) => host.slice());
  expect(effective).toEqual({ source, value: { mode: "explicit", value: walls, unit: "count" } });
  expect(result.recipe).toEqual(reviewed);
  const settings = { machine: {}, process: { outer_wall_line_width: 0, walls }, filaments: [{}], local: {} };
  expect(reviewed.settingsSha256).toBe(createHash("sha256").update(JSON.stringify(settings)).digest("hex"));
  const output = new Uint8Array(bytes);
  expect(result.output).toEqual({ bytes: output.length, sha256: createHash("sha256").update(output).digest("hex") });
  checkDeposits(output, walls);
  return result;
}

test("Global walls, a plate override and its reset change validated settings and closed paths", async ({
  page,
  editor,
}) => {
  await button(page, "Global").click();
  const profile = await checkSlice(editor, 2, "profile");
  await setWalls(page, 2, 3);
  const global = await checkSlice(editor, 3, "global");
  await button(page, "Plate 1").click();
  await setWalls(page, 3, 5);
  const plate = await checkSlice(editor, 5, "plate");
  expect(plate.recipe.plateSha256).toBe(profile.recipe.plateSha256);
  expect(global.recipe.plateSha256).toBe(profile.recipe.plateSha256);
  expect(new Set([profile, global, plate].map(({ recipe }) => recipe.overridesSha256)).size).toBe(3);
  await button(page, "Reset Wall loops").click();
  expect(await checkSlice(editor, 3, "global")).toEqual(global);
});

test("invalid keyboard edits and canceled corrections leave the current slice and document intact", async ({
  page,
  editor,
}) => {
  await checkSlice(editor, 2, "profile");
  const edit = button(page, "Wall loops");
  await edit.press("Enter");
  await expect(loops(page)).toBeFocused();
  await loops(page).fill("0");
  await button(page, "Apply").press("Enter");
  await expect(loops(page)).toHaveAttribute("aria-invalid", "true");
  await expect(loops(page)).toBeFocused();
  await expect(page.getByRole("dialog").getByRole("alert")).toBeVisible();
  await loops(page).fill("4");
  await loops(page).press("Escape");
  await expect(edit).toBeFocused();
  await edit.press("Enter");
  await expect(loops(page)).toHaveValue("2");
  await loops(page).fill("3");
  await button(page, "Cancel").press("Enter");
  await expect(edit).toBeFocused();
  expect(await editor.evaluate((host) => host.unchanged())).toBe(true);
  expect(await editor.evaluate((host) => host.state())).toEqual({ status: "complete" });
});

for (const [colorScheme, width, height] of [
  ["light", 1440, 900],
  ["light", 1280, 800],
  ["dark", 768, 1024],
] as const) {
  test.describe(`${colorScheme} at ${width}px`, () => {
    test.use({ colorScheme, viewport: { width, height } });
    test("an alias opens and focuses the Full field, then returns to the edited plate in Standard", async ({
      page,
      editor,
    }, info) => {
      await expect(page.getByTitle(name)).toBeVisible();
      const panel = page.getByRole("region", { name: "Print settings" });
      await expect(panel).toHaveCSS("color-scheme", colorScheme);
      await expect(button(page, "Standard")).toHaveAttribute("aria-pressed", "true");
      await button(page, "Plate 1").click();
      await setWalls(page, 2, 5);
      await expect(button(page, "Reset Wall loops")).toBeInViewport();
      await page.screenshot({ path: info.outputPath(`standard-${width}.png`) });
      const field = button(page, "Outer wall width");
      await expect(field).toBeHidden();
      await page.getByRole("searchbox", { name: "Search settings" }).fill("external perimeter width");
      await field.press("Enter");
      await expect(button(page, "Full")).toHaveAttribute("aria-pressed", "true");
      await expect(field).toBeFocused();
      await expect(field).toBeInViewport();
      expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`full-${width}.png`) });
      await button(page, "Return to model").press("Enter");
      await expect(button(page, "Standard")).toHaveAttribute("aria-pressed", "true");
      await expect(button(page, "Reset Wall loops")).toBeEnabled();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await checkSlice(editor, 5, "plate");
    });
  });
}
