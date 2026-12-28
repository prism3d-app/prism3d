import { expect, test } from "@playwright/test";
import type { CadEditor } from "../../../apps/cad/web/src/elements/editor/editor";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { type Block, changeInEditor, editorIn, openInEditor } from "./in-editor";

const blocks: readonly Block[] = [
  { name: "Case", type: "block", size: "10 mm" },
  { name: "Lid", type: "block", size: "size" },
];

const rounding: readonly Block[] = [
  { id: "s_plate", name: "Plate", type: "plate", input: { wide: "60 mm", deep: "30 mm", thick: "10 mm" } },
  {
    id: "s_round",
    name: "Round corner",
    type: "rounding",
    input: { radius: "4 mm", edges: [{ kind: "edge", faces: ["s_plate/side/side_1", "s_plate/side/side_2"] }] },
  },
  { id: "s_spare", name: "Spare", type: "block", size: "6 mm" },
];

for (const [width, height] of [
  [1140, 960],
  [956, 720],
] as const) {
  test(`a step that cannot be made is named, and Undo repairs it, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await changeInEditor(page, blocks, "0 mm", true);
    const message = page.getByRole("status", { name: "Failed step" });
    await expect(message.getByRole("heading")).toHaveText("Lid failed.");
    await expect(message).toContainText("The last good model is shown.");
    await expect(message.getByRole("button", { name: "Choose face", exact: true })).toHaveCount(0);
    await expect
      .poll(() => editorIn(page).evaluate(({ design }: CadEditor) => design?.shown.failures.get("s_0002")?.reason))
      .toBe("impossible");
    await expect.poll(() => page.locator("viewport-view").evaluate((view: ViewportView) => view.bodies.length)).toBe(2);
    const lid = page.getByRole("listitem").filter({ has: page.getByText("Lid", { exact: true }) });
    await expect(lid.locator(".cad-editor-failed")).toBeVisible();
    await expect(page.getByText("Last good model", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Undo" }).press("Enter");
    await expect(message).toHaveCount(0);
    await expect(page.getByText("2 bodies", { exact: true })).toBeVisible();
  });
}

test("an unresolved edge does not offer a face replacement", async ({ page }) => {
  await openInEditor(page, rounding);
  await expect
    .poll(() => page.locator("viewport-view").evaluate((view: ViewportView) => view.bodies.map(({ id }) => id)))
    .toEqual(["s_plate/1", "s_spare/1"]);
  const answer = await editorIn(page).evaluate(({ design }: CadEditor) =>
    design?.run({ type: "step.remove", step: "s_plate", allowBroken: true }),
  );
  expect(answer).toEqual({ ok: true, value: [] });
  const message = page.getByRole("status", { name: "Failed step" });
  await expect(message).toBeVisible();
  expect(await editorIn(page).evaluate(({ design }: CadEditor) => design?.shown.failures.get("s_round"))).toEqual({
    reason: "missing",
    field: "input.edges.0",
  });
  await expect(message.getByRole("button", { name: "Choose face", exact: true })).toHaveCount(0);
});
