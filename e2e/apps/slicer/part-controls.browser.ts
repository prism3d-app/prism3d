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

for (const layout of [
  { name: "desktop", width: 1360, height: 960, drag: false },
  { name: "smaller window", width: 1024, height: 720, drag: true },
]) {
  test(`${layout.name}: lock, cancel and confirm moves, then undo and redo without unlocking`, async ({ page }) => {
    await page.setViewportSize({ width: layout.width, height: layout.height });
    await userSession(page);
    await page.goto("/workspace/slicer");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const list = (number: string) => page.getByRole("list", { name: `Parts on plate ${number}` });
    const bracket = "Bracket.stl";
    const partActions = button(`Actions for ${bracket}`);
    const source = button("Plate 01");
    const target = button("Plate 02");
    const targetActions = button("Plate 02 actions");
    await page.getByLabel("Device file").setInputFiles(file(bracket, 0));
    await expect(partActions).toBeVisible();
    await button("Add plate").press("Enter");
    await targetActions.press("Enter");
    await page.getByRole("menuitem", { name: "Lock", exact: true }).press("Enter");
    await expect(target).toHaveAccessibleDescription("Locked");
    await expect(targetActions).toBeFocused();
    await targetActions.press("Control+z");
    await expect(target).not.toHaveAccessibleDescription("Locked");
    await targetActions.press("Control+Shift+z");
    await expect(target).toHaveAccessibleDescription("Locked");

    const choose = async (name: string) => {
      await partActions.press("Enter");
      await button("Move to another plate…").press("Enter");
      await button(name).press("Enter");
    };
    const moveIn = () => (layout.drag ? list("01").getByRole("listitem").dragTo(target) : choose("Plate 02 · Locked"));
    const incoming = page.getByRole("dialog", { name: "Move into locked plate" });
    await source.press("Enter");
    await moveIn();
    await expect(incoming.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(partActions).toBeFocused();
    await moveIn();
    await incoming.getByRole("button", { name: "Move", exact: true }).press("Enter");
    await expect(target).toHaveAttribute("aria-pressed", "true");
    await expect(list("02").getByText(bracket, { exact: true })).toBeVisible();

    const outgoing = page.getByRole("dialog", { name: "Move out of locked plate" });
    if (layout.drag) {
      await list("02").getByRole("listitem").dragTo(source);
      await expect(outgoing).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(partActions).toBeFocused();
    }
    await choose("New plate");
    await outgoing.getByRole("button", { name: "Cancel" }).click();
    await expect(button("Plate 03")).toHaveCount(0);
    await expect(list("02").getByText(bracket, { exact: true })).toBeVisible();
    await choose("New plate");
    await outgoing.getByRole("button", { name: "Move", exact: true }).press("Enter");
    await expect(button("Plate 03")).toHaveAttribute("aria-pressed", "true");
    await expect(list("03").getByText(bracket, { exact: true })).toBeVisible();
    await expect(target).toHaveAccessibleDescription("Locked");
    await expect(button("Plate 03 actions")).toBeFocused();
    await page.keyboard.press("Control+z");
    await expect(button("Plate 03")).toHaveCount(0);
    await target.press("Enter");
    await expect(list("02").getByText(bracket, { exact: true })).toBeVisible();
    await target.press("Control+Shift+z");
    await expect(button("Plate 03")).toBeVisible();
    await expect(list("02").getByRole("listitem")).toHaveCount(0);
    await targetActions.press("Enter");
    await page.getByRole("menuitem", { name: "Unlock", exact: true }).press("Enter");
    await expect(target).not.toHaveAccessibleDescription("Locked");
  });
}
