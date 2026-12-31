import { expect, test } from "@playwright/test";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { userSession } from "../session";

function file(name: string, x: number) {
  const mesh = `solid ${name}
facet normal 0 0 1
outer loop
vertex ${x} 0 0
vertex ${x + 10} 0 0
vertex ${x} 10 0
endloop
endfacet
endsolid`;
  return { name, mimeType: "model/stl", buffer: Buffer.from(mesh) };
}

test("add, move, remove and undo affect the chosen occurrences on the real editor", async ({ page }) => {
  await userSession(page);
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/")) writes.push(request.url());
  });
  await page.goto("/workspace/slicer");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const parts = (number: string) => page.getByRole("list", { name: `Parts on plate ${number}` });
  const first = "Bracket.stl";
  const second = "Spacer.stl";
  await page.getByLabel("Device file").setInputFiles(file(first, 0));
  await expect(parts("01").getByText(first, { exact: true })).toBeVisible();
  await button("Add plate").press("Enter");
  await button("Add part").press("Enter");
  const intake = page.getByRole("dialog", { name: "Add part" });
  await expect(intake.getByText("Add to Plate 02")).toBeVisible();
  await intake.getByLabel("Part file").setInputFiles(file(second, 25));
  await expect(parts("02").getByText(second, { exact: true })).toBeVisible();

  await button("Plate 01").click();
  await button(`Actions for ${first}`).press("Enter");
  await button("Move to another plate…").press("Enter");
  await page.keyboard.press("Escape");
  await expect(parts("01").getByText(first, { exact: true })).toBeVisible();
  await button(`Actions for ${first}`).press("Enter");
  await button("Move to another plate…").press("Enter");
  await page
    .getByRole("dialog", { name: "Move to another plate" })
    .getByRole("button", { name: "Plate 02" })
    .press("Enter");
  await expect(parts("01").getByText(first, { exact: true })).toHaveCount(0);
  await button("Plate 02").click();
  await expect(parts("02").getByRole("listitem")).toHaveCount(2);
  const view = page.locator("viewport-view");
  await expect
    .poll(() =>
      view.evaluate((element: ViewportView) =>
        element.bodies
          .filter(({ geometry }) => !geometry.lines)
          .map(({ geometry }) => geometry.points[0])
          .sort(),
      ),
    )
    .toEqual([0, 25]);

  await button(`Actions for ${second}`).press("Enter");
  await button("Remove part").press("Enter");
  await expect(parts("02").getByText(second, { exact: true })).toHaveCount(0);
  await button("Undo").press("Enter");
  await expect(parts("02").getByText(second, { exact: true })).toBeVisible();
  await button("Undo").press("Enter");
  await expect(parts("02").getByText(first, { exact: true })).toHaveCount(0);
  await button("Plate 01").click();
  await expect(parts("01").getByText(first, { exact: true })).toBeVisible();
  expect(writes).toEqual([]);
});
