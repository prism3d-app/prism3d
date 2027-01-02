import { expect, type Page, test } from "@playwright/test";
import { userSession } from "../session";

function stl(width: number) {
  return Buffer.from(`solid test
facet normal 0 0 1
outer loop
vertex 0 0 0
vertex ${width} 0 0
vertex 0 10 0
endloop
endfacet
endsolid test`);
}

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const discardDialog = (page: Page) => page.getByRole("dialog", { name: "Discard changes?" });
const requests = (page: Page) => {
  const seen: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (/\/files\/[^/]+\/lock\/[^/]+$/.test(path)) return;
    if (path.startsWith("/api/") && (path.endsWith("/original") || request.method() !== "GET")) {
      seen.push(`${request.method()} ${path}`);
    }
  });
  return seen;
};

test("discard on a small screen restores a device copy and removes both history directions", async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 800 });
  await userSession(page);
  await page.goto("/workspace/slicer");
  const transfers = requests(page);
  await page.getByLabel("Device file").setInputFiles({
    name: "Bracket.stl",
    mimeType: "model/stl",
    buffer: stl(10),
  });
  const undo = button(page, "Undo");
  const redo = button(page, "Redo");
  const discard = button(page, "Discard changes");
  const dialog = discardDialog(page);
  const confirm = dialog.getByRole("button", { name: "Discard changes" });
  await expect(undo).toBeDisabled();
  await expect(redo).toBeDisabled();
  await expect(undo).toHaveText("");
  await expect(redo).toHaveText("");
  await expect(discard).toBeDisabled();
  await expect(discard).toBeInViewport();
  await discard.press("Enter");
  await expect(dialog).toHaveCount(0);
  const [worker] = page.workers();
  expect(worker).toBeDefined();

  await button(page, "Plates & parts").press("Enter");
  await button(page, "Add plate").press("Enter");
  await undo.press("Control+z");
  await expect(undo).toBeFocused();
  await expect(discard).toBeDisabled();
  await expect(redo).toBeEnabled();
  await redo.press("Control+Shift+z");
  await expect(button(page, "Plate 02")).toBeVisible();
  await button(page, "Add plate").press("Enter");
  await undo.press("Enter");
  await expect(redo).toBeEnabled();
  await redo.press("Tab");
  await expect(discard).toBeFocused();
  await discard.press("Enter");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await expect(confirm).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(discard).toBeFocused();
  await expect(button(page, "Plate 02")).toBeVisible();
  await expect(undo).toBeEnabled();
  await expect(redo).toBeEnabled();

  await discard.press("Enter");
  await confirm.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(discard).toBeFocused();
  await expect(discard).toBeDisabled();
  await expect(undo).toBeDisabled();
  await expect(redo).toBeDisabled();
  await expect(button(page, "Plate 02")).toHaveCount(0);
  await expect(page.getByRole("listitem").getByText("Bracket.stl", { exact: true })).toBeVisible();
  expect(page.workers()).toEqual([worker]);
  expect(transfers).toEqual([]);
});

test("discard restores the selected Library revision without another read or a write", async ({ page }) => {
  await userSession(page, "fixture");
  await page.route("**/api/projects/library?*", (route) =>
    route.fulfill({ json: { projects: [{ id: "fixture", title: "Revision fixture" }] } }),
  );
  await page.route("**/api/projects/library/fixture/files", (route) =>
    route.fulfill({
      json: {
        files: [
          {
            id: "clip",
            revisions: [
              { id: "early", file_name: "Clip.stl" },
              { id: "latest", file_name: "Clip.stl" },
            ],
          },
        ],
      },
    }),
  );
  await page.route("**/revisions/*/original", (route) =>
    route.fulfill({ body: stl(route.request().url().includes("/early/") ? 10 : 60) }),
  );
  await page.goto("/workspace/slicer?projects=stand-in");
  const transfers = requests(page);
  await button(page, "From Library").click();
  await button(page, "Revision fixture").click();
  await button(page, "Clip.stl Revision 1").click();
  const identity = page.getByText("Revision fixture / Revision 1", { exact: true });
  await expect(identity).toBeVisible();
  await button(page, "Plates & parts").press("Enter");
  await button(page, "Add plate").press("Enter");
  const discard = button(page, "Discard changes");
  const dialog = discardDialog(page);
  await discard.press("Enter");
  await expect(dialog.getByText(/Clip\.stl · Revision 1/)).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).press("Enter");
  await expect(button(page, "Plate 02")).toBeVisible();
  await discard.press("Enter");
  await dialog.getByRole("button", { name: "Discard changes" }).click();
  await expect(identity).toBeVisible();
  await expect(button(page, "Plate 02")).toHaveCount(0);
  await expect(page.getByRole("listitem").getByText("Clip.stl", { exact: true })).toBeVisible();
  expect(transfers).toEqual(["GET /api/projects/library/fixture/revisions/early/original"]);
});
