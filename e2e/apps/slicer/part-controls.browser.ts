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

test("plate and part overflow share an anchored hover menu without moving keyboard focus", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: "dark" });
  await userSession(page);
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles(file("Clip.stl", 0));
  await page.getByRole("button", { name: "Plates & parts" }).click();
  const plate = page.getByRole("button", { name: "Plate 01 actions", exact: true });
  const part = page.getByRole("button", { name: "Actions for Clip.stl" });
  const selection = page.getByRole("button", { name: "Select Clip.stl" });
  const plateMenu = page.getByRole("menu", { name: "Plate 01 actions" });
  const partMenu = page.getByRole("menu", { name: "Actions for Clip.stl" });
  await selection.focus();
  await plate.hover();
  await expect(plateMenu).toBeVisible();
  await expect(selection).toBeFocused();
  const plateAt = await plateMenu.boundingBox();
  await part.hover();
  await expect(plateMenu).toBeHidden();
  await expect(partMenu).toBeVisible();
  const partAt = await partMenu.boundingBox();
  const rowAt = await page.getByRole("listitem").filter({ has: part }).boundingBox();
  const panelAt = await page.getByRole("region", { name: "Plates and parts" }).boundingBox();
  if (!plateAt || !partAt || !rowAt || !panelAt) throw new Error("Missing row menu geometry");
  expect(partAt.x).toBeCloseTo(plateAt.x, 0);
  expect(partAt.x).toBeCloseTo(panelAt.x + panelAt.width + 4, 0);
  expect(partAt.y).toBeCloseTo(rowAt.y, 0);
  expect(partAt.width).toBeCloseTo(200, 0);
  const copy = partMenu.getByRole("menuitem", { name: "Copy…" });
  const color = await copy.evaluate((item) => getComputedStyle(item).color);
  await expect(copy).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await copy.hover();
  await expect(selection).toBeFocused();
  await expect(copy).toHaveCSS("color", color);
  await page.screenshot({ path: info.outputPath("part-menu-dark.png") });
  await copy.click();
  await expect(page.getByRole("dialog", { name: "Copy parts" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(part).toBeFocused();
  await part.press("ArrowUp");
  await expect(partMenu.getByRole("menuitem", { name: "Remove part" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(partMenu).toBeHidden();
  await expect(part).toBeFocused();
  await plate.hover();
  await expect(plateMenu).toBeVisible();
  await page.mouse.move(10, 10);
  await expect(plateMenu).toBeHidden();
});

test.describe("touch overflow menus", () => {
  test.use({ hasTouch: true, colorScheme: "light", viewport: { width: 956, height: 720 } });

  test("tap opens and dismisses the inline part menu", async ({ page }, info) => {
    await userSession(page);
    await page.goto("/workspace/slicer");
    await page.getByLabel("Device file").setInputFiles(file("Clip.stl", 0));
    await page.getByRole("button", { name: "Plates & parts" }).tap();
    const trigger = page.getByRole("button", { name: "Actions for Clip.stl" });
    const menu = page.getByRole("menu", { name: "Actions for Clip.stl" });
    await trigger.tap();
    await expect(menu).toBeInViewport();
    await expect(menu.getByRole("menuitem", { name: "Move to another plate…" })).toBeDisabled();
    await page.screenshot({ path: info.outputPath("part-menu-light.png") });
    await trigger.tap();
    await expect(menu).toBeHidden();
  });
});

test("keyboard lock and unlock apply to the selection behind the anchored part menu", async ({ page }, info) => {
  await userSession(page);
  await page.goto("/workspace/slicer");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.getByLabel("Device file").setInputFiles(file("Clip.stl", 0));
  await button("Plates & parts").press("Enter");
  const actions = button("Actions for Clip.stl");
  const menu = page.getByRole("menu", { name: "Actions for Clip.stl" });
  const lock = menu.getByRole("menuitem", { name: "Lock", exact: true });
  const unlock = menu.getByRole("menuitem", { name: "Unlock", exact: true });
  const badge = page.getByRole("status", { name: "Part placement locks" });
  await actions.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(lock).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(actions).toBeFocused();
  await expect(badge).toBeInViewport();
  const badgeAt = await badge.boundingBox();
  const controlsAt = await button("Views").boundingBox();
  if (!badgeAt || !controlsAt) throw new Error("Missing part lock status or viewport controls");
  expect(badgeAt.y).toBeGreaterThanOrEqual(controlsAt.y + controlsAt.height);
  await expect(button("Plate 01")).not.toHaveAccessibleDescription("Locked");
  await button("Add part").press("Enter");
  await page.getByRole("dialog", { name: "Add part" }).getByLabel("Part file").setInputFiles(file("Spacer.stl", 25));
  const clip = button("Select Clip.stl");
  const spacer = button("Select Spacer.stl");
  await expect(spacer).toBeEnabled();
  await clip.press("Enter");
  await spacer.press("Shift+Enter");

  await actions.press("Enter");
  await expect(lock).toBeEnabled();
  await expect(unlock).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(actions).toBeFocused();
  await expect(clip).toHaveAccessibleDescription("Locked");
  await expect(spacer).not.toHaveAccessibleDescription("Locked");
  await page.screenshot({ path: info.outputPath("mixed-part-locks.png") });
  await actions.press("Enter");
  await unlock.press("Enter");
  await expect(clip).not.toHaveAccessibleDescription("Locked");
  await expect(badge).toHaveCount(0);
  await actions.press("Control+z");
  await expect(clip).toHaveAccessibleDescription("Locked");
  await expect(spacer).not.toHaveAccessibleDescription("Locked");
  await actions.press("Enter");
  await lock.press("Enter");
  await expect(clip).toHaveAccessibleDescription("Locked");
  await expect(spacer).toHaveAccessibleDescription("Locked");
  await actions.press("Control+z");
  await expect(clip).toHaveAccessibleDescription("Locked");
  await expect(spacer).not.toHaveAccessibleDescription("Locked");
  await actions.press("Control+Shift+z");
  await expect(spacer).toHaveAccessibleDescription("Locked");
});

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
  await button("Plates & parts").press("Enter");
  await expect(parts("01").getByText(first, { exact: true })).toBeVisible();
  await button("Add plate").press("Enter");
  await button("Add part").press("Enter");
  const intake = page.getByRole("dialog", { name: "Add part" });
  await expect(intake.getByText("Add to Plate 02")).toBeVisible();
  await intake.getByLabel("Part file").setInputFiles(file(second, 25));
  await expect(parts("02").getByText(second, { exact: true })).toBeVisible();

  await button("Plate 01").click();
  await button(`Actions for ${first}`).press("Enter");
  await page.getByRole("menuitem", { name: "Move to another plate…" }).press("Enter");
  await page.keyboard.press("Escape");
  await expect(parts("01").getByText(first, { exact: true })).toBeVisible();
  await button(`Actions for ${first}`).press("Enter");
  await page.getByRole("menuitem", { name: "Move to another plate…" }).press("Enter");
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
  await page.getByRole("menuitem", { name: "Remove part" }).press("Enter");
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
  await page.getByRole("button", { name: "Plates & parts" }).click();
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

test("copy a selected group by keyboard and commit exactly the preview in one undo step", async ({ page }, info) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await userSession(page);
  await page.goto("/workspace/slicer");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const rows = page.getByRole("list", { name: "Parts on plate 01" }).getByRole("listitem");
  const first = "Bracket.stl";
  const second = "Spacer.stl";
  await page.getByLabel("Device file").setInputFiles(file(first, 0));
  await button("Plates & parts").press("Enter");
  await button("Add part").press("Enter");
  await page.getByRole("dialog", { name: "Add part" }).getByLabel("Part file").setInputFiles(file(second, 25));
  await expect(button(`Select ${second}`)).toBeEnabled();
  await button(`Select ${first}`).press("Enter");
  await button(`Select ${second}`).press("Shift+Enter");
  await expect(button(`Select ${second}`)).toHaveAttribute("aria-pressed", "true");
  const action = button(`Actions for ${first}`);
  const copy = page.getByRole("dialog", { name: "Copy parts" });
  const count = copy.getByRole("spinbutton", { name: "Copies of each" });
  const open = async () => {
    await action.press("Enter");
    await page.getByRole("menuitem", { name: "Copy…" }).press("Enter");
    await expect(count).toBeFocused();
  };
  const view = page.locator("viewport-view");
  const origins = (draft: boolean) =>
    view.evaluate(
      (element: ViewportView, pending) =>
        element.bodies
          .filter(({ geometry, id }) => !geometry.lines && id.startsWith("copy-draft:") === pending)
          .map(({ transform }) => transform?.[3][0] ?? 0),
      draft,
    );
  await open();
  await expect.poll(() => origins(true)).toEqual([37, 37]);
  await count.fill("0");
  await expect(button("Copy")).toBeDisabled();
  await expect.poll(() => origins(true)).toEqual([]);
  await count.fill("2");
  await expect(copy.getByRole("status")).toHaveText("4 new parts. 6 parts after copying.");
  await expect.poll(() => origins(true)).toEqual([37, 74, 37, 74]);
  await page.screenshot({ path: info.outputPath("copy-group-preview.png") });
  await page.keyboard.press("Escape");
  await expect(action).toBeFocused();
  await expect.poll(() => origins(true)).toEqual([]);
  await expect(rows).toHaveCount(2);
  await open();
  await count.fill("2");
  await count.press("Enter");
  await expect(rows).toHaveCount(6);
  await expect(button("Plate 01 actions")).toBeFocused();
  await expect.poll(() => origins(false)).toEqual([0, 0, 37, 74, 37, 74]);
  await button("Undo").press("Enter");
  await expect(rows).toHaveCount(2);
  await button("Redo").press("Enter");
  await expect(rows).toHaveCount(6);
  const copied = `${first} (copy 1)`;
  await button(`Actions for ${copied}`).press("Enter");
  await page.getByRole("menuitem", { name: "Remove part" }).press("Enter");
  await expect(rows).toHaveCount(5);
  await expect(button(`Select ${first}`)).toBeVisible();
});

test("copy a part from an unselected row, flag a possible overlap, and copy it again independently", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1360, height: 960 });
  await userSession(page);
  await page.goto("/workspace/slicer");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const first = "Bracket.stl";
  const neighbour = "Neighbour.stl";
  await page.getByLabel("Device file").setInputFiles(file(first, 0));
  await button("Plates & parts").press("Enter");
  await button("Add part").press("Enter");
  await page.getByRole("dialog", { name: "Add part" }).getByLabel("Part file").setInputFiles(file(neighbour, 13));
  await expect(button(`Select ${neighbour}`)).toBeEnabled();
  await button(`Select ${neighbour}`).press("Enter");
  await button(`Actions for ${first}`).press("Enter");
  await page.getByRole("menuitem", { name: "Lock", exact: true }).press("Enter");
  await expect(button(`Select ${first}`)).toHaveAccessibleDescription("Locked");
  await expect(button(`Select ${neighbour}`)).not.toHaveAccessibleDescription("Locked");
  const openCopy = async (name: string) => {
    await button(`Actions for ${name}`).press("Enter");
    await page.getByRole("menuitem", { name: "Copy…" }).press("Enter");
  };
  await openCopy(first);
  const copy = page.getByRole("dialog", { name: "Copy parts" });
  await expect(copy.getByRole("status")).toHaveText("1 new part. 3 parts after copying.");
  await expect(copy.getByText(/Copies may overlap/)).toBeVisible();
  await page.screenshot({ path: info.outputPath("copy-single-warning.png") });
  await button("Copy").press("Enter");
  await expect(button(`Select ${first} (copy 1)`)).toBeEnabled();
  await expect(button(`Select ${first} (copy 1)`)).not.toHaveAccessibleDescription("Locked");
  await openCopy(`${first} (copy 1)`);
  await button("Copy").press("Enter");
  await expect(button(`Select ${first} (copy 2)`)).toBeEnabled();
  await expect(button(`Select ${first} (copy 1)`)).toBeEnabled();
  await expect(button(`Select ${first}`)).toHaveAccessibleDescription("Locked");
  await expect(button(`Select ${neighbour}`)).toBeEnabled();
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
    await button("Plates & parts").press("Enter");
    await partActions.press("Enter");
    await page.getByRole("menuitem", { name: "Lock", exact: true }).press("Enter");
    await expect(button(`Select ${bracket}`)).toHaveAccessibleDescription("Locked");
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
      await page.getByRole("menuitem", { name: "Move to another plate…" }).press("Enter");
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
    await expect(button(`Select ${bracket}`)).toHaveAccessibleDescription("Locked");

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
    await expect(button(`Select ${bracket}`)).toHaveAccessibleDescription("Locked");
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
