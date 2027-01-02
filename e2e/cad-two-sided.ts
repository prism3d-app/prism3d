import { expect, type Locator, type Page } from "@playwright/test";
import { strToU8, zipSync } from "fflate";
import type { Design, Step } from "../apps/cad/web/src/design/design";
import type { ViewportView } from "../shared/web/src/viewport/surface";
import { depthField, ready } from "./cad-named-sizes";
import { cadPath } from "./cad-page";

const stockProfile: Step = {
  id: "s_outline",
  name: "Stock profile",
  type: "sketch",
  version: 2,
  enabled: true,
  madeBy: "person",
  input: { plane: "xy", shape: "rectangle", x: "0 mm", y: "0 mm", width: "24 mm", height: "20 mm" },
};
const stock: Step = {
  ...stockProfile,
  id: "s_stock",
  name: "Stock",
  type: "extrude",
  version: 1,
  input: { profile: { kind: "step", step: stockProfile.id }, distance: "10 mm" },
};
const spareProfile: Step = {
  ...stockProfile,
  id: "s_spareprofile",
  name: "Spare profile",
  input: { ...stockProfile.input, x: "36 mm" },
};
const spare: Step = {
  ...stock,
  id: "s_spare",
  name: "Spare",
  input: { ...stock.input, profile: { kind: "step", step: spareProfile.id } },
};
const pocket: Step = {
  ...stockProfile,
  id: "s_pocket",
  name: "Pocket profile",
  version: 10,
  // Cross the side of Body 2 at z = 4, between the top and bottom of the stock.
  input: {
    ...stockProfile.input,
    x: "-2 mm",
    y: "5 mm",
    width: "10 mm",
    height: "5 mm",
    placement: { distance: "4 mm", angle: "0 deg", axis: "across" },
  },
};
const savedExtrusion: Step = {
  ...stock,
  name: "Extrude 1",
  version: 6,
  input: { ...stock.input, distance: "12 mm", oppositeDistance: "4 mm" },
};

async function openDesign(page: Page, steps: Step[]) {
  const design: Design = { units: "mm", parameters: [], steps, bodies: [] };
  const source = { format: "prism3d.design", version: 1, ...design };
  const buffer = Buffer.from(zipSync({ "design.json": strToU8(JSON.stringify(source)) }));
  await page.goto(cadPath);
  const chooser = page.waitForEvent("filechooser");
  await button(page, "From this device").click();
  await (await chooser).setFiles({ name: "Two sided.cad", mimeType: "application/zip", buffer });
  await ready(page);
}

const button = (parent: Page | Locator, name: string) => parent.getByRole("button", { name, exact: true });
const card = (page: Page) => page.getByRole("form", { name: "Extrude", exact: true });
const sides = (page: Page) => card(page).getByRole("group", { name: "Fixed distance sides", exact: true });
const distance = (page: Page, side: 1 | 2) => card(page).getByLabel(`Side ${side} distance`, { exact: true });
const extrusion = (page: Page) => button(page.getByRole("complementary", { name: "Steps" }), "Extrude 1");

async function chooseProfile(page: Page, profile: Step) {
  await button(page, "Extrude").press("Enter");
  const picker = page.getByRole("region", { name: "Choose an extrusion profile", exact: true });
  await button(picker, `${profile.name} · Rectangle`).press("Enter");
}

/** Inspect the public viewport meshes: bounds for an extrusion, and the pocket's floor and ceiling for a Cut. */
function solidLevels(page: Page, body?: string) {
  return page.locator("viewport-view").evaluate((view: ViewportView, body) => {
    return view.bodies
      .filter(({ id, geometry, translucent }) => !geometry.lines && !translucent && (body === undefined || id === body))
      .map(({ geometry }) => {
        const z = geometry.points.filter((_, at) => at % 3 === 2).map((value) => Math.round(value * 10_000) / 10_000);
        return [...new Set(z)].sort((a, b) => a - b);
      });
  }, body);
}

/** Shared with the installed Workspace owner check. */
export async function verifyTwoSidedExtrusion(page: Page) {
  await openDesign(page, [stockProfile]);
  await chooseProfile(page, stockProfile);
  await expect(button(sides(page), "One side")).toHaveAttribute("aria-pressed", "true");
  await button(sides(page), "Two sides").press("Enter");
  await expect(button(page, "Side 1 distance handle")).toBeVisible();
  await expect(button(page, "Side 2 distance handle")).toBeVisible();
  const side1 = distance(page, 1);
  const side2 = distance(page, 2);
  const step = extrusion(page);

  await side1.fill("12 mm");
  await side2.fill("4 mm");
  await expect.poll(() => solidLevels(page, "s_preview/1")).toEqual([[-4, 12]]);
  await side1.fill("17 mm");
  await expect(side2).toHaveValue("4 mm");
  await expect.poll(() => solidLevels(page, "s_preview/1")).toEqual([[-4, 17]]);
  await side2.fill("7 mm");
  await expect(side1).toHaveValue("17 mm");
  await expect.poll(() => solidLevels(page, "s_preview/1")).toEqual([[-7, 17]]);
  await expect(step).toHaveCount(0);

  await side2.press("Enter");
  await expect(card(page)).toHaveCount(0);
  await expect(step).toBeVisible();
  await ready(page);
  await expect.poll(() => solidLevels(page)).toEqual([[-7, 17]]);

  await step.press("Enter");
  await expect(side1).toHaveValue("17 mm");
  await expect(side2).toHaveValue("7 mm");
  await side1.fill("20 mm");
  await side2.fill("9 mm");
  await expect.poll(() => solidLevels(page, "s_preview/1")).toEqual([[-9, 20]]);
  await side2.press("Escape");
  await expect(card(page)).toHaveCount(0);
  await expect.poll(() => solidLevels(page)).toEqual([[-7, 17]]);

  await step.press("Enter");
  await expect(side1).toHaveValue("17 mm");
  await expect(side2).toHaveValue("7 mm");
  await side1.press("Escape");
  await expect(card(page)).toHaveCount(0);
  await button(page, "Undo").press("Enter");
  await expect(step).toHaveCount(0);
  await expect(button(page, stockProfile.name)).toBeVisible();
  await ready(page);
  await expect.poll(() => solidLevels(page)).toEqual([]);
}

export async function verifyTwoSidedCutTarget(page: Page) {
  await openDesign(page, [spareProfile, spare, stockProfile, stock, pocket]);
  await chooseProfile(page, pocket);
  await button(card(page), "Cut").press("Enter");
  const targets = page.getByRole("region", { name: "Choose the body to cut", exact: true });
  await button(targets, "Body 2").press("Enter");

  const ends = card(page).getByRole("group", { name: "End condition", exact: true });
  await button(ends, "Through all").press("Enter");
  await expect(sides(page)).toHaveCount(0);
  await button(ends, "Depth").press("Enter");
  await button(sides(page), "Two sides").press("Enter");
  await distance(page, 1).fill("2 mm");
  await distance(page, 2).fill("3 mm");
  await expect.poll(() => solidLevels(page, "s_preview/2")).toEqual([[1, 6]]);
  await distance(page, 1).press("Enter");
  await expect(card(page)).toHaveCount(0);
  await ready(page);
  await expect.poll(() => solidLevels(page, "s_stock/1")).toEqual([[0, 1, 6, 10]]);

  await extrusion(page).press("Enter");
  await button(sides(page), "One side").press("Enter");
  await expect(targets).toHaveCount(0);
  await expect(distance(page, 2)).toHaveCount(0);
  await expect(depthField(page)).toHaveValue("2 mm");
  await expect.poll(() => solidLevels(page, "s_preview/2")).toEqual([[4, 6]]);
  await depthField(page).press("Enter");
  await expect(card(page)).toHaveCount(0);
  await ready(page);
  await expect.poll(() => solidLevels(page, "s_stock/1")).toEqual([[0, 4, 6, 10]]);
  await expect.poll(() => solidLevels(page, "s_spare/1")).toEqual([[0, 10]]);
}

export async function verifyRefusedSideDistance(page: Page) {
  await openDesign(page, [stockProfile, savedExtrusion]);
  await expect.poll(() => solidLevels(page, "s_stock/1")).toEqual([[-4, 12]]);
  await extrusion(page).press("Enter");
  const side1 = distance(page, 1);
  const side2 = distance(page, 2);
  await side2.fill("0 mm");
  await side2.press("Enter");
  await expect(card(page).getByRole("alert")).toBeVisible();
  await expect(side2).toHaveAttribute("aria-invalid", "true");
  await expect(side1).not.toHaveAttribute("aria-invalid", "true");
  await expect(side1).toHaveValue("12 mm");
  await expect.poll(() => solidLevels(page, "s_stock/1")).toEqual([[-4, 12]]);

  await side2.fill("6 mm");
  await side2.press("Enter");
  await expect(card(page)).toHaveCount(0);
  await ready(page);
  await expect.poll(() => solidLevels(page, "s_stock/1")).toEqual([[-6, 12]]);
}
