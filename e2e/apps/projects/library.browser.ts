import { expect } from "@playwright/test";
import type { Project } from "../../../apps/projects/web/src/screen/library";
import { answerRead, libraryApi, test } from "./fixtures";

const record: Project = {
  id: "bench-clamp",
  title: "Bench clamp",
  source_url: null,
  kind: "exchange",
  creator: null,
  license: null,
  file_name: "clamp.step",
  original: { file_name: "clamp.step", size: 64, sha256: "a".repeat(64) },
  revision_id: "first-save",
  location_id: "workshop",
  location_name: "Workshop Library",
  location_revision: "one",
  can_move: false,
  organization: { stage: null, priority: "normal", status: "active" },
};
const detail = `${libraryApi}/bench-clamp`;

for (const [width, columns] of [
  [1356, 3],
  [920, 2],
  [390, 1],
] as const) {
  test(`Library switches between ${columns}-column Gallery and List and restores the project link at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const idea: Project = {
      ...record,
      id: "new-idea",
      title: "Desk organizer idea",
      kind: null,
      revision_id: null,
      file_name: null,
      file_count: 0,
    };
    const bookmark: Project = {
      ...idea,
      id: "saved-link",
      title: "Spool holder reference",
      source_url: "https://example.test/model",
      discovery: { thumbnail_url: "https://imgs.search.brave.com/remote" },
    };
    await answerRead(page, libraryApi, { storage_configured: true, projects: [record, idea, bookmark] });
    await answerRead(page, detail, record);
    await page.route(`**${detail}/working-directory`, (route) => route.fulfill({ status: 404 }));
    await page.goto("/workspace/library");

    const results = page.getByRole("region", { name: "Saved projects" });
    const items = results.getByRole("list");
    const view = results.getByRole("group", { name: "Library view" });
    const gallery = view.getByRole("button", { name: "Gallery" });
    const compact = view.getByRole("button", { name: "List" });
    const project = results.getByRole("link", { name: record.title });
    await expect(gallery).toHaveAttribute("aria-pressed", "true");
    await expect(items.getByRole("listitem")).toHaveCount(3);
    await expect
      .poll(() => items.evaluate((list) => getComputedStyle(list).gridTemplateColumns.split(" ").length))
      .toBe(columns);
    await expect(results.getByRole("link", { name: bookmark.title })).toHaveAttribute(
      "href",
      "/workspace/library/projects/saved-link",
    );
    await expect(project).toContainText("Open project");
    await project.focus();
    await project.press("Enter");
    await expect(page).toHaveURL("/workspace/library/projects/bench-clamp");
    await page.goBack();
    await expect(project).toBeFocused();

    const search = results.getByRole("searchbox");
    await search.fill("bench");
    await compact.press("Space");
    await expect(compact).toHaveAttribute("aria-pressed", "true");
    await expect(items.getByRole("listitem")).toHaveCount(1);
    await expect(search).toHaveValue("bench");
    await expect(items).toHaveCSS("grid-template-columns", /^\d+(\.\d+)?px$/);
    await project.focus();
    await project.press("Enter");
    await page.getByRole("link", { name: "Back to Library" }).click();
    await expect(project).toBeFocused();
    await expect(compact).toHaveAttribute("aria-pressed", "true");
    await expect(search).toHaveValue("bench");
  });
}

test("Library offers the exact original revision of a local STEP rather than a rebuilt 3MF", async ({ page }) => {
  await answerRead(page, libraryApi, { storage_configured: true, projects: [record] });
  await answerRead(page, detail, record);
  await page.route(`**${detail}/working-directory`, (route) => route.fulfill({ status: 404 }));
  await page.goto("/workspace/library");
  await page.getByRole("searchbox", { name: "Search projects" }).fill("bench");
  await page.getByRole("link", { name: "Bench clamp", exact: true }).click();
  await expect(page).toHaveURL("/workspace/library/projects/bench-clamp");
  const link = page.getByRole("link", { name: "Download original", exact: true });
  await expect(link).toHaveAttribute("href", "/api/projects/library/bench-clamp/revisions/first-save/original");
  await expect(link).toHaveAttribute("download", "");
  await expect(page.getByRole("link", { name: "Download 3MF" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /^View on / })).toHaveCount(0);
});

test("Library can filter by a credited license URL without visiting the terms", async ({ page }) => {
  const terms = "https://licenses.example.test/clamp-terms";
  const licensed = { ...record, license: terms };
  await answerRead(page, libraryApi, { storage_configured: true, projects: [licensed] });
  await answerRead(page, detail, licensed);
  await page.route(`**${detail}/working-directory`, (route) => route.fulfill({ status: 404 }));

  await page.goto("/workspace/library");
  const card = page.getByRole("listitem").getByRole("link", { name: "Bench clamp", exact: true });
  const search = page.getByRole("searchbox", { name: "Search projects" });
  await expect(card).toHaveAttribute("href", "/workspace/library/projects/bench-clamp");
  await search.fill("different-terms");
  await expect(card).toHaveCount(0);
  await search.fill("clamp-terms");
  await expect(card).toHaveAttribute("href", "/workspace/library/projects/bench-clamp");
  await card.click();
  await expect(page.getByRole("definition")).toHaveText(terms);
  await page.goBack();
  await expect(card).toBeFocused();
  await expect(search).toHaveValue("clamp-terms");
  // The fixture rejects any request outside Projects, including a request for the license terms.
});
