import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect } from "@playwright/test";
import type { FileRevision, ProjectHistory } from "../../../apps/projects/web/src/project-files/file-api";
import type { Project } from "../../../apps/projects/web/src/screen/library";
import type { PublishedApp } from "../../../shared/web/src/manifest";
import { required } from "../../required";
import { capture, fixedWorkshop } from "../../visual";
import { answerDestinations, answerRead, importHeaders, libraryApi, test } from "./fixtures";

fixedWorkshop();

test.beforeEach(async ({ page }) => {
  // Use the Admin session shape shared by the archived base and the current app.
  await answerRead(page, "/api/session/permissions", { role: "admin", profile: "test-maker", version: 1 });
});

// The same capture runs against the base and the candidate. Use the routes of the build being served.
const host = required(process.env["PRISM3D_VISUAL_HOST"], "isolated host directory");
const manifest = resolve(host, "../apps/projects/web/dist/manifest.json");
const publication: Pick<PublishedApp, "routes" | "sidebar"> = JSON.parse(readFileSync(manifest, "utf8"));
function destination(label: string) {
  const item = publication.sidebar.find((entry) => entry.label === label);
  return required(item, `${label} destination`).path;
}
const libraryPage = destination("Library");
const projectRoute = required(
  publication.routes.find(({ path }) => path.startsWith(`${libraryPage}/`) && path.endsWith("/{id}")),
  "Library project route",
).path;

const root = "apps/projects/web/src";
const shared = "shared/web/document.css";
const pageLayout = [`${root}/elements/page/page.ts`, `${root}/elements/page/page.css`, shared];
const bracket = {
  id: "bracket",
  title: "Desk bracket",
  kind: "print",
  creator: "Rowan",
  license: "CC BY 4.0",
  source_url: null,
  file_name: "bracket.3mf",
  file_count: 2,
  revision_id: "first",
  location_id: "workshop",
  location_name: "Workshop Library",
  location_revision: "one",
  can_move: true,
  organization: { stage: "testing", priority: "high", status: "active" },
  details: { description: "Holds a shelf under a desk.", plate_count: 2 },
} satisfies Project;
const hook: Project = {
  ...bracket,
  id: "hook",
  title: "Bench hook",
  kind: "exchange",
  creator: null,
  license: null,
  file_name: "hook.step",
  file_count: 1,
  organization: { stage: null, priority: "normal", status: "active" },
  details: null,
};

test("capture the Library with two saved projects", async ({ page }, info) => {
  await answerRead(page, libraryApi, { storage_configured: true, projects: [bracket, hook] });
  await page.goto(libraryPage);
  const row = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: bracket.title }) });
  await expect(row).toBeVisible();
  const sources = [
    `${root}/elements/library/library.ts`,
    `${root}/elements/library/rows.ts`,
    `${root}/elements/library/results.ts`,
    `${root}/elements/library/cover.ts`,
    `${root}/elements/library/library.css`,
    `${root}/elements/library/filters.ts`,
    `${root}/elements/library/filters.css`,
    ...pageLayout,
  ];
  const sort = page.getByRole("button", { name: "Sort & filter" });
  // The same scenario also drives older Library publications without the panel.
  if (await sort.count()) await sort.click();
  await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
  await capture(page, info, "library", {
    title: { locator: page.getByRole("heading", { name: "Library", level: 1, exact: true }), sources },
    "current-section": {
      locator: page.getByRole("navigation", { name: "Library" }).getByRole("link", { name: "Projects" }),
      sources: [`${root}/screen/ui.ts`, ...pageLayout],
    },
    add: { locator: page.getByRole("link", { name: "Add to Library" }), sources },
    search: { locator: page.getByRole("searchbox", { name: "Search projects" }), sources },
    "sort-and-filter": { locator: page.getByRole("region", { name: "Sort & filter" }), sources },
    results: { locator: page.getByRole("region", { name: "Saved projects" }), sources },
    "project-row": { locator: row, sources },
    "project-title": { locator: row.getByRole("heading"), sources },
  });
});

test("capture a project with its files, snapshots and working directory", async ({ page }, info) => {
  const revision: FileRevision = {
    id: bracket.revision_id,
    file_name: bracket.file_name,
    origin: "manual_import",
    saved_at: "2026-01-01T13:12:11Z",
    saved_by: "maker",
    parent_revision_id: null,
    derivation: null,
    size: 1600,
    sha256: "a".repeat(64),
  };
  const detail = `${libraryApi}/${bracket.id}`;
  // A hidden move keeps the external-change scan, which would poll, out of the capture.
  await answerRead(page, detail, { ...bracket, can_move: false });
  await answerRead(page, `${detail}/files`, {
    generation: 1,
    models: [{ id: "arm", name: "Arm" }],
    files: [
      { id: "plate", file_name: bracket.file_name, kind: "print", model_id: null, revisions: [revision] },
      {
        id: "arm-source",
        file_name: "arm.step",
        kind: "exchange",
        model_id: "arm",
        revisions: [{ ...revision, id: "arm-first", file_name: "arm.step" }],
      },
    ],
  } satisfies ProjectHistory);
  await answerRead(page, `${detail}/snapshots`, {
    snapshots: [
      {
        id: "fit",
        name: "First fit",
        description: null,
        created_by: "maker",
        created_at: "2026-01-01T14:00:00Z",
        generation: 1,
        release: true,
        file_count: 2,
      },
    ],
  });
  await answerRead(page, `${detail}/working-directory`, {
    location_id: bracket.location_id,
    location_revision: bracket.location_revision,
    directory: "desk-bracket",
    ready: true,
    published: true,
  });
  await page.goto(projectRoute.replace("{id}", encodeURIComponent(bracket.id)));
  const files = page.getByRole("navigation", { name: "File browser" });
  const directory = page.getByRole("region", { name: "Working directory" });
  await page.getByRole("button", { name: "Snapshots" }).click();
  const snapshot = page.getByRole("button", { name: "First fit" });
  await expect(files.getByRole("button", { name: /arm\.step/ })).toBeVisible();
  await expect(directory).toBeVisible();
  await expect(snapshot).toBeVisible();
  // Playwright scrolls Snapshots into view before clicking it. Capture the
  // open panel from the document origin, not wherever that click landed.
  await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
  const element = `${root}/elements/project-detail`;
  const header = [`${element}/project-detail.ts`, `${element}/project-detail.css`, ...pageLayout];
  const organization = [`${element}/organization.ts`, `${element}/organization.css`, ...header];
  // The organization panel precedes Files and About in the same flow.
  const browser = [`${element}/browser.ts`, `${element}/file-browser.css`, "shared/web/chip.css", ...organization];
  await capture(page, info, "project", {
    title: { locator: page.getByRole("heading", { name: bracket.title }), sources: header },
    "project-sections": {
      locator: page.getByRole("navigation", { name: "Project sections" }),
      sources: [`${element}/notes/notes.ts`, ...header],
    },
    organization: { locator: page.getByRole("region", { name: "Project details" }), sources: organization },
    about: { locator: page.locator("#about"), sources: organization },
    files: { locator: page.locator("#files"), sources: [`${element}/files.ts`, ...organization] },
    "file-browser": { locator: files, sources: browser },
    "pinned-filter": { locator: files.getByRole("button", { name: "Pinned", exact: true }), sources: browser },
    "file-search": { locator: files.getByRole("searchbox", { name: "Find files" }), sources: browser },
    "file-entry": { locator: files.getByRole("button", { name: /arm\.step/ }), sources: browser },
    snapshot: {
      locator: snapshot,
      sources: [`${element}/snapshots.ts`, `${element}/file-panels.css`, ...organization],
    },
    "working-directory": {
      locator: directory,
      sources: [`${element}/publication.ts`, `${element}/file-panels.css`, ...header],
    },
  });
});

test("capture the ways to add files to the Library", async ({ page }, info) => {
  await page.route(`**${libraryApi}`, (route) =>
    route.fulfill({
      headers: importHeaders,
      json: { storage_configured: true, projects: [bracket], inboxes: ["Incoming"] },
    }),
  );
  await answerDestinations(page);
  await page.goto(`${libraryPage}/import`);
  const choose = page.getByRole("button", { name: "Choose files" });
  await expect(choose).toBeVisible();
  const element = `${root}/elements/import-project`;
  const sources = [
    `${element}/import-project.ts`,
    `${element}/import-project.css`,
    `${root}/intake/device-picker.ts`,
    `${root}/intake/inbox-picker.ts`,
    "shared/web/action.css",
    ...pageLayout,
  ];
  const panel = (label: string) => page.locator("projects-import-project .card").filter({ hasText: label });
  await capture(page, info, "add-to-library", {
    "device-panel": { locator: panel("From this device"), sources },
    "drop-zone": {
      locator: page.locator(".projects-import-project-drop-zone"),
      sources,
    },
    "choose-files": { locator: choose, sources },
    "choose-inbox": { locator: page.getByRole("button", { name: "Choose from Inbox" }), sources },
    "saved-revision": { locator: page.getByRole("button", { name: "From a saved revision" }), sources },
    "details-panel": { locator: panel("Other places to get files"), sources },
  });
});
