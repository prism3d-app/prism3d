import { expect, type Page } from "@playwright/test";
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

const ready: Project["organization"] = { stage: "ready", priority: "high", status: "active" };

function savedRecord(id: string, title: string, organization = ready): Project {
  return { ...record, id, title, organization };
}

function libraryControls(page: Page) {
  const results = page.getByRole("region", { name: "Saved projects" });
  const items = results.getByRole("list");
  const panel = results.getByRole("region", { name: "Sort & filter" });
  const view = results.getByRole("group", { name: "Library view" });
  return {
    results,
    items,
    titles: items.getByRole("heading"),
    count: results.getByRole("status"),
    search: results.getByRole("searchbox", { name: "Search projects" }),
    disclosure: results.getByRole("button", { name: "Sort & filter", exact: true }),
    panel,
    choices: {
      sort: panel.getByRole("combobox", { name: "Sort", exact: true }),
      stage: panel.getByRole("combobox", { name: "Stage", exact: true }),
      priority: panel.getByRole("combobox", { name: "Priority", exact: true }),
      status: panel.getByRole("combobox", { name: "Status", exact: true }),
    },
    galleryView: view.getByRole("button", { name: "Gallery", exact: true }),
    listView: view.getByRole("button", { name: "List", exact: true }),
  };
}

test("Library search stays local and combines with sort and filters in Gallery and List", async ({ page }) => {
  const projects = [
    savedRecord("zebra", "Zebra clamp"),
    savedRecord("cedar", "Cedar clamp", { ...ready, status: "completed" }),
    savedRecord("pin", "Pin clamp", { ...ready, stage: null }),
    savedRecord("maple", "Maple clamp", { ...ready, priority: "normal" }),
    savedRecord("birch", "Birch clamp"),
    savedRecord("anvil", "Anvil bracket"),
  ];
  // The fixture fails on every unhandled API or external request, including Discover search.
  await answerRead(page, libraryApi, { storage_configured: true, projects });
  await page.goto("/workspace/library");

  const { results, items, titles, count, search, disclosure, panel, choices, galleryView, listView } =
    libraryControls(page);
  const { sort, stage, priority, status } = choices;
  const recentClamps = ["Zebra clamp", "Cedar clamp", "Pin clamp", "Maple clamp", "Birch clamp"];
  const filteredClamps = ["Birch clamp", "Zebra clamp"];
  await expect(galleryView).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("searchbox", { name: "Search model sites", exact: true })).toHaveCount(0);
  await expect(count).toHaveText("6 projects");
  await search.fill("CLAMP");
  await expect(count).toHaveText("5 matches");
  await expect(titles).toHaveText(recentClamps);

  await disclosure.click();
  await expect(panel).toBeVisible();
  await expect(sort).toHaveValue("recent");
  await sort.selectOption("title");
  await stage.selectOption("ready");
  await expect(panel.getByRole("button", { name: "Show 4 projects", exact: true })).toBeVisible();
  await priority.selectOption("high");
  await expect(panel.getByRole("button", { name: "Show 3 projects", exact: true })).toBeVisible();
  await status.selectOption("active");
  await expect(titles).toHaveText(recentClamps);
  await expect(count).toHaveText("5 matches");
  await panel.getByRole("button", { name: "Show 2 projects", exact: true }).click();
  await expect(panel).toBeHidden();
  await expect(titles).toHaveText(filteredClamps);
  await expect(count).toHaveText("2 matches");

  await listView.click();
  await expect(listView).toHaveAttribute("aria-pressed", "true");
  await expect(items).toHaveCount(1);
  await expect(titles).toHaveText(filteredClamps);
  await expect(count).toHaveText("2 matches");

  await disclosure.click();
  await panel.getByRole("button", { name: "Clear filters", exact: true }).click();
  await expect(search).toHaveValue("CLAMP");
  await expect(sort).toHaveValue("title");
  await expect(panel.getByRole("button", { name: "Show 5 projects", exact: true })).toBeVisible();
  await stage.selectOption("unset");
  await expect(panel.getByRole("button", { name: /^Show 1 projects?$/ })).toBeVisible();
  await sort.selectOption("recent");
  await panel.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(panel).toBeHidden();
  await expect(titles).toHaveText(filteredClamps);
  await disclosure.click();
  await expect(sort).toHaveValue("title");
  await expect(panel.getByRole("button", { name: "Show 2 projects", exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Cancel", exact: true }).click();

  await search.fill("unmatched");
  await expect(count).toHaveText("0 matches");
  await expect(items.getByRole("listitem")).toHaveCount(0);
  await results.getByRole("button", { name: "Clear search", exact: true }).click();
  await expect(search).toHaveValue("");
  await expect(count).toHaveText("3 matches");
  await expect(titles).toHaveText(["Anvil bracket", "Birch clamp", "Zebra clamp"]);

  await search.fill("unmatched");
  await results.getByRole("button", { name: "Show all 6 projects", exact: true }).click();
  await expect(search).toHaveValue("");
  await expect(count).toHaveText("6 projects");
  await expect(listView).toHaveAttribute("aria-pressed", "true");
  await expect(titles).toHaveText([
    "Anvil bracket",
    "Birch clamp",
    "Cedar clamp",
    "Maple clamp",
    "Pin clamp",
    "Zebra clamp",
  ]);
});

test("Library restores applied choices, scroll and the opened project link on both return paths", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 700 });
  const clamps = Array.from({ length: 36 }, (_, index) => {
    const number = String(index + 1).padStart(2, "0");
    return savedRecord(`clamp-${number}`, `Clamp ${number}`);
  });
  const opened = savedRecord("clamp-28", "Clamp 28");
  const openedApi = `${libraryApi}/${opened.id}`;
  await answerRead(page, libraryApi, {
    storage_configured: true,
    projects: [
      ...clamps.toReversed(),
      savedRecord("in-progress", "Clamp prototype", { ...ready, stage: "design" }),
      savedRecord("in-queue", "Clamp spare", { ...ready, priority: "normal" }),
      savedRecord("done", "Clamp fixture", { ...ready, status: "completed" }),
      savedRecord("other", "Spool holder"),
    ],
  });
  await answerRead(page, openedApi, opened);
  await page.route(`**${openedApi}/working-directory`, (route) => route.fulfill({ status: 404 }));
  await page.goto("/workspace/library");

  const { results, titles, count, search, disclosure, panel, choices, listView } = libraryControls(page);
  const { sort, stage, priority, status } = choices;
  await search.fill("Clamp");
  await disclosure.click();
  await sort.selectOption("title");
  await stage.selectOption("ready");
  await priority.selectOption("high");
  await status.selectOption("active");
  await panel.getByRole("button", { name: "Show 36 projects", exact: true }).click();
  await listView.click();

  const link = results.getByRole("link", { name: opened.title, exact: true });
  const back = page.getByRole("link", { name: "Back to Library", exact: true });
  const returnPaths = [
    ["Back to Library", () => back.click()],
    ["browser Back", () => page.goBack()],
  ] as const;
  for (const [method, returnToLibrary] of returnPaths) {
    await test.step(`Return through ${method}`, async () => {
      await link.focus();
      await link.evaluate((element) => element.scrollIntoView({ block: "center" }));
      const scrollY = await page.evaluate(() => window.scrollY);
      expect(scrollY).toBeGreaterThan(700);
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(`/workspace/library/projects/${opened.id}`);
      await expect(page.getByRole("heading", { name: opened.title, exact: true })).toBeVisible();
      await returnToLibrary();

      await expect(page).toHaveURL("/workspace/library");
      await expect(search).toHaveValue("Clamp");
      await expect(listView).toHaveAttribute("aria-pressed", "true");
      await expect(count).toHaveText("36 matches");
      await expect(titles).toHaveText(clamps.map(({ title }) => title));
      await expect(link).toBeFocused();
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(scrollY);
    });
  }
});
