import { expect, type Page, test } from "@playwright/test";
import type { DesignState } from "../../../apps/cad/web/src/design/history";
import type { FaceReference } from "../../../apps/cad/web/src/design/references";
import type { CadEditor } from "../../../apps/cad/web/src/elements/editor/editor";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { type Block, editorIn, openInEditor } from "./in-editor";

const lostHole = { x: "46 mm", y: "15 mm", radius: "5 mm" };
const probe = {
  id: "s_probe",
  name: "Locate insert",
  type: "face-probe",
  input: { face: { kind: "face", face: "s_lost/side/circle_1" }, offset: "2 mm", flipped: true },
} as const satisfies Block;
const steps: readonly Block[] = [
  { id: "s_plate", name: "Plate", type: "plate", input: { wide: "60 mm", deep: "30 mm", thick: "10 mm" } },
  { id: "s_hole", name: "Retained hole", type: "hole", input: { x: "30 mm", y: "15 mm", radius: "5 mm" } },
  { id: "s_lost", name: "Movable hole", type: "hole", input: lostHole },
  probe,
  // The current prefix must not include this body, even if the rebuild went on after the failure.
  { id: "s_after", name: "Later body", type: "block", size: "4 mm" },
];

const failure = { reason: "missing", field: "input.face" };
const lastGood = { bodies: ["s_plate/1", "s_after/1"], bores: [true, true] };
const pickPreview = { bodies: ["s_plate/1"], bores: [true, false] };
const repaired = { bodies: ["s_plate/1", "s_after/1"], bores: [true, false] };
const failedStep = (page: Page) => page.getByRole("status", { name: "Failed step" });
const choose = (page: Page) => failedStep(page).getByRole("button", { name: "Choose face", exact: true });
const cancel = (page: Page) => failedStep(page).getByRole("button", { name: "Cancel", exact: true });
const model = (page: Page) => page.locator("viewport-view");
const footer = (page: Page) => page.locator("cad-editor footer");
const instruction = (page: Page) => footer(page).getByText("Click a flat face · Esc cancels", { exact: true });
const state = (page: Page) => editorIn(page).evaluate(({ design }: CadEditor) => design?.shown.state);
const probeFailure = (page: Page) =>
  editorIn(page).evaluate(({ design }: CadEditor, id) => design?.shown.failures.get(id), probe.id);

/** Read the mesh actually sent to the viewport. The plate only has interior vertices at its two bores. */
function visibleModel(page: Page) {
  return model(page).evaluate((view: ViewportView) => {
    const visible = view.bodies.filter(({ visible }) => visible !== false);
    const points = visible.find(({ id }) => id === "s_plate/1")?.geometry.points ?? [];
    const bores = [30, 46].map((x) => {
      for (let at = 0; at < points.length; at += 3) {
        if (Math.abs((points[at] ?? Infinity) - x) < 6 && Math.abs((points[at + 1] ?? Infinity) - 15) < 6) return true;
      }
      return false;
    });
    return { bodies: visible.map(({ id }) => id), bores };
  });
}

async function loseFace(page: Page) {
  await openInEditor(page, steps);
  await expect.poll(() => visibleModel(page)).toEqual(lastGood);
  // The producing step still runs, but its cutter now misses the plate and makes no face on it.
  const answer = await editorIn(page).evaluate(
    ({ design }: CadEditor, input) => design?.run({ type: "step.change", step: "s_lost", input }),
    { ...lostHole, x: "75 mm" },
  );
  expect(answer).toEqual({ ok: true, value: [] });
  await expect.poll(() => probeFailure(page)).toEqual(failure);
  await expect(choose(page)).toBeVisible();
  await expect.poll(() => visibleModel(page)).toEqual(lastGood);
  const before = await state(page);
  if (!before) throw new Error("The failed design is not open");
  return before;
}

async function expectChoosing(page: Page) {
  await expect(cancel(page)).toBeVisible();
  await expect(choose(page)).toHaveCount(0);
  await expect(footer(page).getByText(`Choose a face for ${probe.name}`, { exact: true })).toBeVisible();
  await expect(instruction(page)).toBeVisible();
  await expect.poll(() => visibleModel(page)).toEqual(pickPreview);
}

async function position(page: Page, point: readonly [number, number, number]) {
  const at = await model(page).evaluate((view: ViewportView, point) => {
    const canvas = view.querySelector("canvas");
    const box = canvas?.getBoundingClientRect();
    const seen = view.sight?.place(point);
    if (!box || !seen) return undefined;
    const [x, y] = [box.left + seen[0], box.top + seen[1]];
    return { x, y, onCanvas: document.elementFromPoint(x, y) === canvas };
  }, point);
  if (!at?.onCanvas) throw new Error(`The point ${point.join(", ")} is not on the canvas`);
  return at;
}

async function clickModel(page: Page, point: readonly [number, number, number]) {
  const { x, y } = await position(page, point);
  await page.mouse.click(x, y);
}

async function aimAtBore(page: Page, point: readonly [number, number, number]) {
  const { x, y } = await position(page, point);
  await page.mouse.move(x, y);
  await expect
    .poll(() =>
      editorIn(page).evaluate(({ design }: CadEditor) => {
        const selection = design?.drawing.selection;
        const face = selection?.pointed;
        if (face?.kind !== "face") return undefined;
        return selection?.models.find(({ id }) => id === face.body)?.parts?.forms[face.index]?.kind;
      }),
    )
    .toBe("hole");
}

async function expectRepair(page: Page, before: DesignState, face: FaceReference) {
  await expect(failedStep(page)).toHaveCount(0);
  await expect(instruction(page)).toHaveCount(0);
  await expect.poll(() => probeFailure(page)).toBeUndefined();
  await expect.poll(() => visibleModel(page)).toEqual(repaired);
  const expected = {
    ...before.design,
    steps: before.design.steps.map((step) =>
      step.id === probe.id ? { ...step, input: { ...probe.input, face } } : step,
    ),
  };
  expect(await state(page)).toEqual({ number: before.number + 1, design: expected });
}

for (const [width, height] of [
  [1360, 960],
  [1024, 720],
] as const) {
  test(`only a flat viewport pick repairs the missing face, in one undoable edit, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const before = await loseFace(page);
    await model(page).getByRole("button", { name: "Fit", exact: true }).click();
    // Far wall of the retained bore, visible from the default 3D view.
    const bore = [27.5, 19.33, 6] as const;
    await aimAtBore(page, bore);
    await choose(page).click();
    await expectChoosing(page);

    await clickModel(page, bore);
    await expectChoosing(page);
    await clickModel(page, [30, -24, 0]);
    await expectChoosing(page);
    expect(await state(page)).toEqual(before);

    // This is solid top face only in the prefix, not in the last good model with its second bore.
    await clickModel(page, [46, 15, 10]);
    await expectRepair(page, before, { kind: "face", face: "s_plate/end" });
    await page.getByRole("button", { name: "Undo", exact: true }).press("Enter");
    await expect(choose(page)).toBeVisible();
    await expect.poll(() => probeFailure(page)).toEqual(failure);
    expect(await state(page)).toEqual({ number: before.number + 2, design: before.design });
  });
}

test("Cancel and Escape both restore the last good model without editing", async ({ page }) => {
  const before = await loseFace(page);
  await choose(page).click();
  await expectChoosing(page);
  await cancel(page).click();
  await expect(choose(page)).toBeVisible();
  await expect(instruction(page)).toHaveCount(0);
  await expect.poll(() => visibleModel(page)).toEqual(lastGood);
  expect(await state(page)).toEqual(before);

  await choose(page).press("Enter");
  await expectChoosing(page);
  await page.keyboard.press("Escape");
  await expect(choose(page)).toBeVisible();
  await expect(instruction(page)).toHaveCount(0);
  await expect.poll(() => visibleModel(page)).toEqual(lastGood);
  expect(await state(page)).toEqual(before);
});

test("a face out of sight can repair the step from Bodies using the keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  const before = await loseFace(page);
  await choose(page).press("Enter");
  await expectChoosing(page);
  const panel = page.getByRole("complementary", { name: "Steps" });
  await panel
    .locator("summary")
    .filter({ has: page.getByRole("heading", { name: "Bodies", exact: true }) })
    .press("Enter");
  await panel.getByRole("button", { name: "Expand Body 1", exact: true }).press("Enter");
  await panel.getByRole("button", { name: "Bottom face", exact: true }).press("Space");
  await expectRepair(page, before, { kind: "face", face: "s_plate/start" });
});
