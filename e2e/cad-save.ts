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

interface Saved {
  readonly file_name: string;
  readonly revisions: readonly { readonly origin: string }[];
}

async function filesIn(page: Page, id: string) {
  const { files }: { files: Saved[] } = await (await page.request.get(`${library}/${id}/files`)).json();
  return files.map(({ file_name, revisions }) => [file_name, ...revisions.map(({ origin }) => origin)]).toSorted();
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
