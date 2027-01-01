import { createHash } from "node:crypto";
import { test as base, expect, type JSHandle, type Page } from "@playwright/test";
import {
  deposits,
  expectedDeposits,
  type WallCounts,
} from "../../../apps/slicer/web/src/elements/page/__tests__/print-settings-paths";
import { stockOrcaModels } from "../../slicer-orca-model";
import type { mount } from "./print-settings";

type Editor = JSHandle<Awaited<ReturnType<typeof mount>>>;
const name = `${"Threaded-collar-".repeat(9)}calibration-block.stl`;

async function withEditor<T>(page: Page, model: Parameters<typeof mount>[0], use: (editor: Editor) => Promise<T>) {
  await page.goto("/.isolated-ready");
  await page.setContent("<!doctype html><html lang='en'><body></body></html>");
  const editor = await page.evaluateHandle(async (input) => {
    const path = "/slicer/print-settings.ts";
    const fixture: typeof import("./print-settings") = await import(path);
    return fixture.mount(input);
  }, model);
  try {
    await expect.poll(() => editor.evaluate((host) => host.ready())).toBe("ready");
    await button(page, "Review print settings").click();
    await expect(button(page, "Wall loops")).toBeEnabled();
    return await use(editor);
  } finally {
    await editor.evaluate((host) => host.close());
    await editor.dispose();
  }
}

const test = base.extend<{ editor: Editor }>({
  editor: async ({ page }, use) => {
    const [block] = stockOrcaModels();
    if (!block) throw new Error("Missing block STL");
    await withEditor(page, { name, stl: Array.from(block.buffer) }, use);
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
  await expect(button(page, "Wall loops")).toBeEnabled();
}

const resolved = (source: string, value: number) => ({ source, value: { mode: "explicit", value, unit: "count" } });
const digest = (value: object) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function expectedSettings(counts: WallCounts, source: "profile" | "global" | "plate") {
  // Collar 2 always inherits. Equal counts here mean no exception, not a pinned copy.
  const pair = typeof counts !== "number";
  const walls = pair ? counts[1] : counts;
  const exception = pair && counts[0] !== walls ? counts[0] : undefined;
  const parent = resolved(source, walls);
  const local = pair ? [exception ? resolved("object", exception) : parent, parent] : [];
  const delta = exception ? { i0: { walls: exception } } : {};
  const settings = { machine: {}, process: { outer_wall_line_width: 0, walls }, filaments: [{}], local: delta };
  const process = source === "profile" ? {} : { walls };
  return { parent, local, settings, overrides: { distributionId: "one", ...settings, process } };
}

async function checkSlice(editor: Editor, counts: WallCounts, source: "profile" | "global" | "plate") {
  await expect.poll(() => editor.evaluate((host) => host.state())).toEqual({ status: "idle" });
  const ids = typeof counts === "number" ? [] : ["i0", "i1"];
  const { bytes, effective, local, reviewed, result } = await editor.evaluate((host, ids) => host.slice(ids), ids);
  const expected = expectedSettings(counts, source);
  expect(effective).toEqual(expected.parent);
  expect(local).toEqual(expected.local);
  expect(result.recipe).toEqual(reviewed);
  expect(reviewed.settingsSha256).toBe(digest(expected.settings));
  expect(reviewed.overridesSha256).toBe(digest(expected.overrides));
  const output = new Uint8Array(bytes);
  expect(result.output).toEqual({ bytes: output.length, sha256: createHash("sha256").update(output).digest("hex") });
  expect(deposits(output)).toEqual(expectedDeposits(counts));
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

async function selectCollar(page: Page, name: string) {
  const select = button(page, `Select ${name}`);
  await expect(select).toBeEnabled();
  await select.press("Enter");
  await expect(select).toHaveAttribute("aria-pressed", "true");
  const edit = button(page, `Edit part: ${name}`);
  await expect(edit).toHaveAttribute("aria-pressed", "false");
  return edit;
}

async function editFirst(page: Page) {
  await button(page, "Plates & parts").press("Enter");
  const edit = await selectCollar(page, "Collar 1");
  await expect(button(page, "Global")).toHaveAttribute("aria-pressed", "true");
  await edit.press("Enter");
  await expect(edit).toHaveAttribute("aria-pressed", "true");
}

async function resetWalls(page: Page) {
  const reset = button(page, "Reset Wall loops");
  await reset.press("Enter");
  await expect(reset).toBeHidden();
  await expect(button(page, "Wall loops")).toBeEnabled();
}

test("multi-select leaves part editing without redirecting an override to a sibling", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await withEditor(page, "collars", async (editor) => {
    await editFirst(page);
    await setWalls(page, 2, 4);
    const second = button(page, "Select Collar 2");
    await second.click({ modifiers: ["Shift"] });
    await expect(page.locator('[data-part-settings-unavailable="multiple"]')).toBeVisible();
    await expect(button(page, "Global")).toHaveAttribute("aria-pressed", "true");
    await expect(button(page, "Reset Wall loops")).toBeHidden();
    await second.click({ modifiers: ["Shift"] });
    const edit = button(page, "Edit part: Collar 1");
    await expect(edit).toHaveAttribute("aria-pressed", "false");
    await edit.press("Enter");
    await expect(button(page, "Reset Wall loops")).toBeInViewport({ ratio: 1 });
    await expect(page.locator("[data-inherited]")).toBeInViewport({ ratio: 1 });
    await checkSlice(editor, [4, 2], "profile");
  });
});

test("only Collar 1 keeps its own walls across Global and plate edits, editable 3MF reopen and resets", async ({
  page,
}, info) => {
  const original = await withEditor(page, "collars", async (editor) => {
    const profile = await checkSlice(editor, [2, 2], "profile");
    await editFirst(page);
    await expect(button(page, "Reset Wall loops")).toBeHidden();
    expect(await editor.evaluate((host) => host.unchanged())).toBe(true);
    await setWalls(page, 2, 4);
    await checkSlice(editor, [4, 2], "profile");
    await expect(button(page, "Edit part: Collar 1")).toHaveAttribute("aria-pressed", "true");
    const sibling = await selectCollar(page, "Collar 2");
    await expect(button(page, "Edit part: Collar 1")).toBeHidden();
    await sibling.press("Enter");
    await expect(sibling).toHaveAttribute("aria-pressed", "true");
    await expect(button(page, "Reset Wall loops")).toBeHidden();
    await button(page, "Wall loops").press("Enter");
    await expect(loops(page)).toHaveValue("2");
    await loops(page).press("Escape");
    await expect(button(page, "Wall loops")).toBeFocused();
    expect(await editor.evaluate((host) => host.state())).toEqual({ status: "complete" });
    await button(page, "Global").press("Enter");
    await setWalls(page, 2, 3);
    await checkSlice(editor, [4, 3], "global");
    await button(page, "Plate 1").press("Enter");
    await setWalls(page, 3, 5);
    const result = await checkSlice(editor, [4, 5], "plate");
    expect(result.recipe.plateSha256).toBe(profile.recipe.plateSha256);
    return { saved: await editor.evaluate((host) => host.save()), result };
  });

  const reset = await withEditor(page, { saved: original.saved }, async (editor) => {
    expect(await checkSlice(editor, [4, 5], "plate")).toEqual(original.result);
    await editFirst(page);
    await expect(button(page, "Reset Wall loops")).toBeInViewport({ ratio: 1 });
    await expect(page.locator("[data-inherited]")).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath("collar-1-override.png") });
    await resetWalls(page);
    await checkSlice(editor, [5, 5], "plate");
    await button(page, "Plate 1").press("Enter");
    await resetWalls(page);
    await checkSlice(editor, [3, 3], "global");
    return editor.evaluate((host) => host.save());
  });

  await withEditor(page, { saved: reset }, async (editor) => {
    await checkSlice(editor, [3, 3], "global");
    await button(page, "Global").press("Enter");
    await setWalls(page, 3, 2);
    await checkSlice(editor, [2, 2], "global");
  });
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
