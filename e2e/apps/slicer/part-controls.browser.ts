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
  await parts("01").getByRole("listitem").dragTo(button("Plate 02"));
  await expect(parts("01").getByText(first, { exact: true })).toHaveCount(0);
  await button("Plate 02").click();
  await expect(parts("02").getByText(first, { exact: true })).toBeVisible();
  expect(writes).toEqual([]);
});

test("adding from Library reads only the chosen revision and cancels without changing the plate", async ({ page }) => {
  await userSession(page, "fixture");
  await page.route("**/api/projects/library?*", (route) =>
    route.fulfill({ json: { projects: [{ id: "fixture", title: "Part fixture" }] } }),
  );
  await page.route("**/api/projects/library/fixture/files", (route) =>
    route.fulfill({
      json: {
        files: [
          {
            id: "spacer",
            revisions: [
              { id: "early", file_name: "Spacer.stl" },
              { id: "late", file_name: "Spacer.stl" },
            ],
          },
        ],
      },
    }),
  );
  const requests: string[] = [];
  let first = true;
  const holder = Promise.withResolvers<void>();
  await page.route("**/revisions/*/original", async (route) => {
    requests.push(new URL(route.request().url()).pathname);
    if (first) {
      first = false;
      await holder.promise;
    }
    await route.fulfill({ body: file("Spacer.stl", 25).buffer }).catch(() => {});
  });
  await page.goto("/workspace/slicer?projects=stand-in");
  await page.getByLabel("Device file").setInputFiles(file("Bracket.stl", 0));
  const selectPart = async () => {
    await page.getByRole("button", { name: "Add part" }).press("Enter");
    await page.getByRole("dialog", { name: "Add part" }).getByRole("button", { name: "From Library" }).press("Enter");
    const chooser = page.locator("projects-choose-file");
    await chooser.getByRole("button", { name: "Part fixture", exact: true }).click();
    await chooser.getByRole("button", { name: "Spacer.stl Revision 1", exact: true }).click();
  };
  try {
    await selectPart();
    await expect.poll(() => requests.length).toBe(1);
    await page.getByRole("dialog", { name: "Reading parts" }).getByRole("button", { name: "Cancel" }).click();
  } finally {
    holder.resolve();
  }
  const plate = page.getByRole("list", { name: "Parts on plate 01" });
  await expect(plate.getByRole("listitem")).toHaveCount(1);
  await selectPart();
  await expect(plate.getByText("Spacer.stl", { exact: true })).toBeVisible();
  expect(requests).toEqual(Array(2).fill("/api/projects/library/fixture/revisions/early/original"));
});
