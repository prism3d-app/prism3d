import { expect, type Page } from "@playwright/test";
import { cadPath } from "./cad-page";
import { required } from "./required";

const library = "/api/projects/library";

async function startSaving(page: Page, name: string) {
  await page.goto(cadPath);
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Save design" });
  await dialog.getByRole("textbox", { name: "Design name" }).fill(name);
  return dialog;
}

async function expectSaved(page: Page, project: string) {
  await expect(page.getByRole("dialog", { name: "Save design" })).toHaveCount(0);
  await expect(page.getByText(`${project} / Revision 1`, { exact: true })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Saved to Library" })).toBeVisible();
}

async function projectsNamed(page: Page, title: string) {
  const { projects }: { projects: { id: string; title: string }[] } = await (await page.request.get(library)).json();
  return projects.filter((project) => project.title === title);
}

interface Revision {
  readonly id: string;
  readonly origin: string;
  readonly parent_revision_id: string | null;
}

interface Saved {
  readonly file_name: string;
  readonly revisions: readonly Revision[];
}

async function savedIn(page: Page, id: string) {
  const { files }: { files: Saved[] } = await (await page.request.get(`${library}/${id}/files`)).json();
  return files;
}

async function filesIn(page: Page, id: string) {
  return (await savedIn(page, id))
    .map(({ file_name, revisions }) => [file_name, ...revisions.map(({ origin }) => origin)])
    .toSorted();
}

/**
 * Saves one design to a new project and one to that project, through a connection that drops first the request and then
 * the answer. Library has each of them once.
 */
export async function savesNewDesigns(page: Page, project: string) {
  const toNew = await startSaving(page, "Sensor case");
  await toNew.getByRole("button", { name: /^New project/ }).click();
  await toNew.getByRole("textbox", { name: "Project name" }).fill(project);
  expect(await projectsNamed(page, project)).toEqual([]);
  await page.route("**/library/grouped", (route) => route.abort(), { times: 1 });
  await toNew.getByRole("button", { name: "Create and save" }).click();
  await expect(toNew.getByRole("alert")).toContainText("The connection to Library was interrupted.");
  expect(await projectsNamed(page, project)).toEqual([]);
  await toNew.getByRole("button", { name: "Try again" }).click();
  await expectSaved(page, project);
  await expect(page).toHaveTitle(/^Sensor case · CAD/);

  const toExisting = await startSaving(page, "Lid");
  await toExisting.getByRole("button", { name: /^Existing project/ }).click();
  await toExisting.getByRole("button", { name: project }).click();
  // Library saves it, and the answer never arrives.
  await page.route(
    "**/library/grouped",
    async (route) => {
      await route.fetch();
      await route.abort();
    },
    { times: 1 },
  );
  await toExisting.getByRole("button", { name: "Save to project" }).click();
  await expectSaved(page, project);

  const [saved, ...others] = await projectsNamed(page, project);
  expect(others).toEqual([]);
  const { id } = required(saved, "the new project");
  expect(await filesIn(page, id)).toEqual([
    ["Lid.cad", "own_design"],
    ["Sensor case.cad", "own_design"],
  ]);
  await page.goto(`/workspace/library/projects/${id}`);
  const revision = page.getByRole("group", { name: "Lid.cad, revision 1", exact: true });
  await expect(revision.getByText("Revision 1 · Created here")).toBeVisible();

  await page.goto(cadPath);
  await page.getByRole("button", { name: "From Library" }).click();
  await page.getByRole("button", { name: project }).click();
  await page.getByRole("button", { name: /^Sensor case\.cad/ }).click();
  await expectSaved(page, project);
}

/**
 * No tool can change a design yet, so this leaves in the browser what an interrupted edit does: the design, as changes
 * to that revision.
 */
async function leaveChanges(page: Page, saved: { readonly projectId: string; readonly revisionId: string }) {
  await page.goto(cadPath);
  await page.evaluate(async (saved) => {
    const read = async (path: string) => {
      const response = await fetch(path);
      if (!response.ok) throw new Error(`${path}: ${response.status}`);
      return response;
    };
    const { profile } = await (await read("/api/session/permissions")).json();
    const original = `/api/projects/library/${saved.projectId}/revisions/${saved.revisionId}/original`;
    const bytes = await (await read(original)).arrayBuffer();
    const settled = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const database = await settled(indexedDB.open("prism3d-cad", 1));
    const transaction = database.transaction(["drafts", "files"], "readwrite");
    const about = { id: "interrupted", name: "Sensor case", writer: "another tab", stamp: "1", editedAt: Date.now() };
    await settled(transaction.objectStore("drafts").put({ ...about, profile, saved }));
    await settled(transaction.objectStore("files").put(bytes, about.id));
    database.close();
  }, saved);
}

async function resumeAndSave(page: Page) {
  await page.reload();
  await page.getByRole("button", { name: "Resume editing" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Unsaved changes" })).toBeVisible();
  await page.getByRole("button", { name: "Save revision" }).click();
  return page.getByRole("dialog", { name: "Save design" });
}

/**
 * Saves changes to a design in that project as a revision, through a connection that drops the answer, and then other
 * changes to the same revision as a branch. Library has each of them once.
 */
export async function savesRevisions(page: Page, projectTitle: string) {
  const [project] = await projectsNamed(page, projectTitle);
  const { id: projectId } = required(project, "the project");
  const fileName = "Sensor case.cad";
  const history = async () =>
    required(
      (await savedIn(page, projectId)).find(({ file_name }) => file_name === fileName),
      "the design",
    ).revisions;
  const [first] = await history();
  const { id: revisionId } = required(first, "its revision");
  const from = { projectId, projectTitle, revisionId, revision: 1, fileName };

  await leaveChanges(page, from);
  let hasDropped = false;
  await page.route("**/library/*/files", async (route) => {
    if (hasDropped || route.request().method() !== "POST") return route.fallback();
    hasDropped = true;
    await route.fetch();
    await route.abort();
  });
  const saving = await resumeAndSave(page);
  await expect(saving.getByRole("alert")).toContainText("The connection to Library was interrupted.");
  await saving.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText(`${projectTitle} / Revision 2`, { exact: true })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Saved to Library" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Save revision" })).toBeDisabled();

  await leaveChanges(page, from);
  const branching = await resumeAndSave(page);
  await expect(branching.getByRole("heading", { name: "Start a new branch?" })).toBeVisible();
  expect(await history()).toHaveLength(2);
  await branching.getByRole("button", { name: "Save branch" }).click();
  await expect(
    page.getByText(`${projectTitle} / Revision 3 · Branched from revision 1`, { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Branch saved" })).toBeVisible();
  expect((await history()).map(({ origin, parent_revision_id }) => [origin, parent_revision_id])).toEqual([
    ["own_design", null],
    ["parent", revisionId],
    ["parent", revisionId],
  ]);
}
