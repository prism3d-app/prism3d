import { expect, type Page } from "@playwright/test";
import { strToU8, zipSync } from "fflate";
import type { Design, Step } from "../apps/cad/web/src/design/design";
import type { ViewportView } from "../shared/web/src/viewport/surface";
import { expectSolidHeights, ready } from "./cad-named-sizes";
import { cadPath } from "./cad-page";

const block: Step = {
  id: "s_stock",
  name: "Stock profile",
  type: "sketch",
  version: 2,
  enabled: true,
  madeBy: "person",
  input: { plane: "xy", shape: "rectangle", x: "0 mm", y: "0 mm", width: "36 mm", height: "28 mm" },
};
const plate: Step = {
  ...block,
  id: "s_plate",
  name: "Stock",
  type: "extrude",
  version: 1,
  input: { profile: { kind: "step", step: block.id }, distance: "12 mm" },
};
const profile: Step = {
  ...block,
  id: "s_outline",
  name: "Second profile",
  input: { ...block.input, x: "48 mm", width: "12 mm", height: "10 mm" },
};
const design: Design = { units: "mm", parameters: [], steps: [block, plate, profile], bodies: [] };
const guide: Step = {
  ...plate,
  id: "s_guide",
  name: "Guide",
  input: { profile: { kind: "step", step: profile.id }, distance: "6 mm" },
};
const pocket: Step = {
  ...block,
  id: "s_pocket",
  name: "Pocket profile",
  input: { ...block.input, x: "8 mm", y: "8 mm", width: "12 mm", height: "10 mm" },
};
const cut: Design = { ...design, steps: [...design.steps, guide, pocket] };
const unreachableFace: Step = {
  ...plate,
  id: "s_named",
  name: "Named extension",
  version: 5,
  input: {
    profile: { kind: "step", step: profile.id },
    end: "face",
    endFace: { kind: "face", face: "s_plate/start" },
  },
};

async function openDesign(page: Page, value: Design) {
  const source = { format: "prism3d.design", version: 1, ...value };
  const buffer = Buffer.from(zipSync({ "design.json": strToU8(JSON.stringify(source)) }));
  await page.goto(cadPath);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "From this device" }).click();
  await (await chooser).setFiles({ name: "Named end face.cad", mimeType: "application/zip", buffer });
  await ready(page);
}

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const newStep = (page: Page) => button(page, "Extrude 1");

async function chooseFace(page: Page, face: string, number = 1) {
  const tree = page.getByRole("complementary", { name: "Steps" });
  const heading = page.getByRole("heading", { name: "Bodies", exact: true });
  const section = tree.locator("details").filter({ has: heading });
  if ((await section.getAttribute("open")) === null) {
    await section.locator("summary").filter({ has: heading }).press("Enter");
  }
  const body = section.locator("li.cad-editor-body").filter({
    has: button(page, `Body ${number}`),
  });
  const fold = body.getByRole("button", { name: new RegExp(`^(Expand|Collapse) Body ${number}$`) });
  await expect(fold).toBeVisible();
  if ((await fold.getAttribute("aria-expanded")) === "false") await fold.press("Enter");
  const candidate = body.getByRole("button", { name: face, exact: true });
  await expect(candidate).toBeEnabled();
  await candidate.press("Enter");
}

const computedDepth = (page: Page, depth: number) =>
  page.getByText(new RegExp(`^(?:Calculated depth · )?${depth} mm$`));

/** Shared by the built editor, standalone Workspace and the full Workshop. */
export async function verifyEndFace(page: Page) {
  await openDesign(page, design);
  await expectSolidHeights(page, [12]);
  await button(page, "Extrude").press("Enter");
  await button(page, "Second profile · Rectangle").press("Enter");
  await button(page, "Up to face").press("Enter");
  await chooseFace(page, "Top face");
  await expect(computedDepth(page, 12)).toBeVisible();
  await expect(button(page, "Extrusion depth handle")).toHaveCount(0);
  await expect(newStep(page)).toHaveCount(0);
  await button(page, "Up to face").press("Enter");
  await expect(newStep(page)).toBeVisible();
  await ready(page);
  await expectSolidHeights(page, [12, 12]);

  await newStep(page).press("Enter");
  await expect(computedDepth(page, 12)).toBeVisible();
  await page.keyboard.press("Escape");
  await button(page, "Undo").press("Enter");
  await expect(newStep(page)).toHaveCount(0);
  await ready(page);
  await expectSolidHeights(page, [12]);
}

function pocketDepths(page: Page) {
  return page.locator("viewport-view").evaluate((viewport: ViewportView) => {
    const stock = viewport.bodies.find(({ id }) => id === "s_plate/1");
    return [...new Set(stock?.geometry.points.filter((_, at) => at % 3 === 2))].sort((a, b) => a - b);
  });
}

/** The cutting target and the geometry used to end the cut are deliberately separate bodies. */
export async function verifyCutEndFace(page: Page) {
  await openDesign(page, cut);
  await expectSolidHeights(page, [6, 12]);
  await button(page, "Extrude").press("Enter");
  await button(page, "Pocket profile · Rectangle").press("Enter");
  await button(page, "Cut").press("Enter");
  const target = page.getByRole("region", { name: "Choose the body to cut", exact: true });
  await target.getByRole("button", { name: "Body 1", exact: true }).press("Enter");
  await button(page, "Up to face").press("Enter");
  await chooseFace(page, "Top face", 2);
  await expect(computedDepth(page, 6)).toBeVisible();
  await expect(newStep(page)).toHaveCount(0);
  await button(page, "Cut to face").press("Enter");
  await expect(newStep(page)).toBeVisible();
  await ready(page);
  await expect.poll(() => pocketDepths(page)).toEqual([0, 6, 12]);
  await expectSolidHeights(page, [6, 12]);
  await button(page, "Undo").press("Enter");
  await expect(newStep(page)).toHaveCount(0);
  await ready(page);
  await expect.poll(() => pocketDepths(page)).toEqual([0, 12]);
}

export async function verifyEndFaceRepair(page: Page) {
  await openDesign(page, { ...design, steps: [...design.steps, unreachableFace] });
  const failed = page.getByRole("status", { name: "Failed step", exact: true });
  await expect(failed).toContainText("The end face is not ahead of the sketch");
  await failed.getByRole("button", { name: "Choose face", exact: true }).press("Enter");
  await expect(failed).toContainText("The model just before this step is shown.");
  await chooseFace(page, "Bottom face");
  await expect(failed.getByRole("alert")).toContainText("CAD couldn’t use that face.");
  await expectSolidHeights(page, [12]);
  await chooseFace(page, "Top face");
  await expect(failed).toHaveCount(0);
  await ready(page);
  await expectSolidHeights(page, [12, 12]);
  await button(page, "Undo").press("Enter");
  await expect(failed).toContainText("The end face is not ahead of the sketch");
}
