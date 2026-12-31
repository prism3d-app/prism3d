import { expect, test } from "@playwright/test";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { userSession } from "../session";

function triangle(name: string, x: number, y: number) {
  return {
    name,
    mimeType: "model/stl",
    buffer: Buffer.from(
      `solid Part\nfacet normal 0 0 1\nouter loop\nvertex ${x} ${y} 0\nvertex ${x + 8} ${y} 0\nvertex ${x} ${y + 6} 0\nendloop\nendfacet\nendsolid`,
    ),
  };
}

test("pick parts in the viewport and list, then nudge only the selected group with undo", async ({ page }) => {
  await userSession(page);
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles(triangle("Bracket.stl", 0, 0));
  const tools = page.getByRole("group", { name: "Part placement" });
  await expect(tools.getByRole("button", { name: "Move" })).toBeDisabled();
  await page.getByRole("button", { name: "Add part", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Add part" })
    .getByLabel("Part file")
    .setInputFiles(triangle("Spacer.stl", 20, 20));
  const first = page.getByRole("button", { name: "Select Bracket.stl" });
  const second = page.getByRole("button", { name: "Select Spacer.stl" });
  await expect(second).toBeEnabled();

  const viewport = page.locator("viewport-view");
  const canvas = viewport.locator("canvas");
  const point = await viewport.evaluate((view: ViewportView) => {
    const at = view.sight?.place([2, 2, 0]);
    if (!at) throw new Error("No viewport projection");
    return { x: at[0], y: at[1] };
  });
  await canvas.click({ position: point });
  await expect(first).toHaveAttribute("aria-pressed", "true");
  await second.click({ modifiers: ["Shift"] });
  await expect(second).toHaveAttribute("aria-pressed", "true");
  await tools.getByRole("button", { name: "Move" }).press("Enter");

  const placements = () =>
    viewport.evaluate((view: ViewportView) =>
      view.bodies.filter(({ geometry }) => !geometry.lines).map(({ transform }) => transform?.[3] ?? [0, 0, 0]),
    );
  await canvas.press("ArrowRight");
  await expect.poll(placements).toEqual([
    [1, 0, 0],
    [1, 0, 0],
  ]);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(placements).toEqual([
    [0, 0, 0],
    [0, 0, 0],
  ]);
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await expect.poll(placements).toEqual([
    [1, 0, 0],
    [1, 0, 0],
  ]);
});
