import { expect } from "@playwright/test";
import type { FileRevision, ProjectHistory } from "../../../apps/projects/web/src/project-files/file-api";
import type { Project } from "../../../apps/projects/web/src/screen/library";
import { verifyBudget } from "../figma/check";
import { checkControls, checkTextLink } from "../figma/controls";
import { measure } from "../figma/measure";
import { answerRead, importHeaders, libraryApi, test } from "./fixtures";

const project = {
  id: "bracket",
  title: "Desk bracket",
  kind: "print",
  creator: null,
  license: null,
  source_url: null,
  file_name: "bracket.3mf",
  file_count: 1,
  revision_id: "first",
  location_id: "workshop",
  location_name: "Workshop Library",
  location_revision: "one",
  can_move: true,
  organization: { stage: null, priority: "normal", status: "active" },
  details: { has_cover: true },
} satisfies Project;

test("Add to Library actions match the Figma components", async ({ page }) => {
  await page.route(`**${libraryApi}`, (route) =>
    route.fulfill({
      headers: importHeaders,
      json: { storage_configured: true, projects: [project], inboxes: ["Incoming"] },
    }),
  );
  await page.goto("/workspace/library/import");

  // The three intake choices use Projects' own button, secondary and link styles, all on native buttons.
  await checkControls(page, "projects-import-project", {
    primary: page.getByRole("button", { name: "Choose files" }),
    secondary: page.getByRole("button", { name: "Choose from Inbox" }),
    text: page.getByRole("button", { name: "From a saved revision" }),
  });
});

test("Project file filters, snapshot controls and file type match the Figma components", async ({ page }) => {
  const revision: FileRevision = {
    id: project.revision_id,
    file_name: project.file_name,
    origin: "manual_import",
    saved_at: "2026-04-03T13:12:11Z",
    saved_by: "maker",
    parent_revision_id: null,
    derivation: null,
    size: 1600,
    sha256: "a".repeat(64),
  };
  const detail = `${libraryApi}/${project.id}`;
  await answerRead(page, detail, project);
  await answerRead(page, `${detail}/files`, {
    generation: 1,
    models: [],
    files: [{ id: "plate", file_name: project.file_name, kind: "print", model_id: null, revisions: [revision] }],
  } satisfies ProjectHistory);
  await answerRead(page, `${detail}/snapshots`, { snapshots: [] });
  await page.route(`**${detail}/working-directory`, (route) => route.fulfill({ status: 404 }));
  // Without a cover, the placeholder repeats the badge's 3MF label.
  await page.route(`**${detail}/cover`, (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg"/>' }),
  );
  await page.goto(`/workspace/library/projects/${project.id}`);
  await checkTextLink("projects-project-detail", page.getByRole("link", { name: "Browse files" }));
  const notes = page.getByRole("button", { name: "Notes", exact: true });
  await checkTextLink("projects-project-detail", notes);
  await notes.hover();
  expect(await measure(notes, "label", "projects-project-detail")).toMatchObject({ color: "--ink" });
  await page.getByRole("button", { name: "Snapshots" }).click();
  const filters = page.getByRole("navigation", { name: "File browser" });
  await filters.getByRole("button", { name: "Pinned" }).click();

  const name = page.getByRole("textbox", { name: "Snapshot name" });
  await expect(name).toHaveCSS("width", "478px");
  // 320px Field plus the page and card insets (16px each) and card borders.
  await page.setViewportSize({ width: 386, height: 900 });
  await expect(name).toHaveCSS("width", "320px");
  await checkControls(page, "projects-project-detail", {
    field: name,
    checkbox: page.getByRole("checkbox", { name: "Mark as release" }),
    chip: [
      filters.getByRole("button", { name: "Branched", pressed: false }),
      filters.getByRole("button", { name: "Pinned", pressed: true }),
    ],
    badge: page.getByText("3MF", { exact: true }),
  });
  await name.fill("Wide bracket");
  expect(await measure(name, "value", "projects-project-detail")).toMatchObject({ color: "--ink" });
  await name.clear();
  expect(await measure(name, "value", "projects-project-detail")).toMatchObject({ color: "--muted" });
});

test("Projects agrees with the Figma difference budget", verifyBudget);
