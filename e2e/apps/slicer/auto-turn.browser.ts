import { expect, type Page, test } from "@playwright/test";
import { strToU8, zipSync } from "fflate";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { userSession } from "../session";
import { leavePage, openPage, watchVisits } from "../visits";

function fixture() {
  // A closed wedge with an irregular roof, plus a single-sheet object.
  const points = [
    [0, 0, 0],
    [20, 0, 0],
    [20, 20, 0],
    [0, 20, 0],
    [0, 0, 5],
    [20, 0, 20],
    [20, 20, 20],
    [0, 20, 5],
  ];
  const faces = [
    [0, 2, 1],
    [0, 3, 2],
    [4, 5, 6],
    [4, 6, 7],
    [0, 1, 5],
    [0, 5, 4],
    [1, 2, 6],
    [1, 6, 5],
    [2, 3, 7],
    [2, 7, 6],
    [3, 0, 4],
    [3, 4, 7],
  ];
  const vertices = points.map(([x, y, z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`).join("");
  const triangles = faces.map(([a, b, c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`);
  const mesh = (id: number, name: string, facets = triangles.join("")) =>
    `<object id="${id}" name="${name}"><mesh><vertices>${vertices}</vertices><triangles>${facets}</triangles></mesh></object>`;
  return {
    name: "Support exposure.3mf",
    mimeType: "model/3mf",
    buffer: Buffer.from(
      zipSync({
        "[Content_Types].xml": strToU8(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`),
        "_rels/.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/main.model"/></Relationships>`),
        "3D/main.model": strToU8(`<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
        <resources>${mesh(1, "Tip")}${mesh(2, "Spare")}${mesh(3, "Seated")}${mesh(4, "Sheet", triangles[0] ?? "")}</resources><build>
        <item objectid="1" transform="1 0 0 0 -1 0 0 0 -1 30 55 20"/>
        <item objectid="2" transform="-1 0 0 0 -1 0 0 0 -1 105 55 20"/>
        <item objectid="3" transform="1 0 0 0 1 0 0 0 1 30 80 0"/>
        <item objectid="4" transform="1 0 0 0 1 0 0 0 1 80 80 0"/>
        </build></model>`),
        "Metadata/project_settings.config": strToU8(
          JSON.stringify({ printable_area: ["0x0", "140x0", "140x140", "0x140"] }),
        ),
      }),
    ),
  };
}

const view = (page: Page) => page.locator("viewport-view");
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const dialog = (page: Page, name: string) => page.getByRole("dialog", { name, exact: true });
const turn = (page: Page) => button(page, "Reduce supports");
const row = (page: Page, name: string) => button(page, `Select ${name}`);
const review = (page: Page) => dialog(page, "Reduce supports");

function placements(page: Page) {
  return view(page).evaluate((element: ViewportView) =>
    element.bodies.filter(({ id }) => String(id).startsWith("3mf:")).map(({ transform }) => transform),
  );
}

async function action(page: Page, menu: string, command: string) {
  await button(page, menu).press("Enter");
  await page.getByRole("menu", { name: menu }).getByRole("menuitem", { name: command, exact: true }).press("Enter");
}

test.use({ viewport: { width: 1920, height: 960 }, reducedMotion: "reduce" });

test.beforeEach(async ({ page }) => {
  await userSession(page);
  await watchVisits(page);
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles(fixture());
  await button(page, "Plates & parts").click();
  await expect(row(page, "Tip")).toBeEnabled();
  await expect.poll(() => placements(page)).toHaveLength(4);
});

test("Shift+R previews an estimate, Escape discards, and one undo restores the confirmed multi-part turn", async ({
  page,
}) => {
  const before = await placements(page);
  await row(page, "Tip").click();
  await row(page, "Spare").click({ modifiers: ["Shift"] });
  await row(page, "Spare").press("Shift+r");
  await expect(review(page)).toContainText("2 to turn");
  await expect(review(page)).toContainText("Estimated 100% less support exposure");
  await page.keyboard.press("Escape");
  await expect(review(page)).toBeHidden();
  await expect(turn(page)).toBeFocused();
  await expect(button(page, "Undo")).toBeDisabled();
  expect(await placements(page)).toEqual(before);

  await turn(page).press("Enter");
  await review(page).getByRole("button", { name: "Apply turn" }).press("Enter");
  await expect(review(page)).toBeHidden();
  await expect.poll(async () => (await placements(page))[0]).not.toEqual(before[0]);
  const after = await placements(page);
  expect(after[1]).not.toEqual(before[1]);
  expect(after.slice(2)).toEqual(before.slice(2));
  await button(page, "Undo").click();
  await expect.poll(() => placements(page)).toEqual(before);
  await expect(button(page, "Undo")).toBeDisabled();
  await button(page, "Redo").click();
  await expect.poll(() => placements(page)).toEqual(after);
  await leavePage(page);
  await expect(view(page)).toHaveCount(0);
  await openPage(page);
  await expect.poll(() => placements(page)).toEqual(after);
});

test("the part menu turns only unlocked parts and a locked plate offers manual Rotate", async ({ page }) => {
  const before = await placements(page);
  await action(page, "Actions for Spare", "Lock");
  await action(page, "Actions for Spare", "Reduce supports");
  const locked = dialog(page, "Cannot turn automatically");
  await expect(locked).toContainText("locked for automatic changes");
  await locked.getByRole("button", { name: "Back", exact: true }).click();
  await row(page, "Tip").click();
  await row(page, "Spare").click({ modifiers: ["Shift"] });
  await turn(page).click();
  await expect(review(page)).toContainText("1 to turn · 1 locked");
  await button(page, "Apply turn").click();
  await expect.poll(async () => (await placements(page))[0]).not.toEqual(before[0]);
  expect((await placements(page)).slice(1)).toEqual(before.slice(1));

  await action(page, "Plate 01 actions", "Lock");
  await turn(page).click();
  await expect(locked).toContainText("This plate is locked");
  await locked.getByRole("button", { name: "Rotate by hand" }).click();
  await expect(button(page, "Rotate")).toHaveAttribute("aria-pressed", "true");
});

test("already-seated and open geometry produce distinct no-change states without an undo entry", async ({ page }) => {
  const before = await placements(page);
  await turn(page).click();
  await expect(review(page)).toContainText("Select a part to turn.");
  await button(page, "Back to plate").click();
  await row(page, "Seated").click();
  await turn(page).click();
  await expect(dialog(page, "No clear improvement")).toContainText("Nothing was changed.");
  await page.keyboard.press("Escape");
  await row(page, "Sheet").click();
  await turn(page).click();
  await expect(dialog(page, "Cannot turn automatically")).toContainText("1 could not be checked");
  await button(page, "Back to plate").click();
  await expect(button(page, "Undo")).toBeDisabled();
  expect(await placements(page)).toEqual(before);
});
