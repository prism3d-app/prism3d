import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, type Page, type TestInfo } from "@playwright/test";
import { strFromU8, unzipSync, zipSync } from "fflate";
import type { Design } from "../apps/cad/web/src/design/design";
import { cadPath } from "./cad-page";
import { required } from "./required";

const library = "/api/projects/library";
const projectTitle = "CAD source recovery fixture";
const sourceName = "Source assembly";
const nativeName = `${sourceName}.cad`;
const sourcePath = new URL("../apps/slicer/web/src/open/__tests__/fixtures/step/assembly.step", import.meta.url);
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const editor = (page: Page) => page.getByRole("region", { name: "Design", exact: true });
const steps = (page: Page) => page.getByRole("complementary", { name: "Steps", exact: true });
const sketch = (page: Page) => steps(page).getByRole("button", { name: "Sketch 1", exact: true });
const draft = (page: Page) => page.getByRole("button", { name: `Open ${sourceName}`, exact: true });
const ready = (page: Page) => expect(editor(page)).toHaveAttribute("aria-busy", "false");

interface Revision {
  readonly id: string;
  readonly parent_revision_id: string | null;
}

async function pickFile(page: Page, name: string, buffer: Buffer) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "From this device" }).click();
  await (await chooser).setFiles({ name, mimeType: "application/octet-stream", buffer });
}

async function openStep(page: Page, bytes: Buffer) {
  await page.goto(cadPath);
  await pickFile(page, `${sourceName}.step`, bytes);
  await expect(page.locator("[data-step-size]")).toHaveText("50 × 20 × 30 mm");
  await page.getByRole("button", { name: "Edit on top" }).click();
  await ready(page);
  await expect(steps(page).getByText("Fixed original", { exact: true })).toBeVisible();
  await expect(page.getByText("2 bodies", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();
}

async function saveInitial(page: Page) {
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Save design" });
  await dialog.getByRole("button", { name: /^New project/ }).click();
  await dialog.getByRole("textbox", { name: "Project name" }).fill(projectTitle);
  await dialog.getByRole("button", { name: "Create and save" }).click();
  await expect(page.getByText(`${projectTitle} / Revision 1`, { exact: true })).toBeVisible();
  const response = await page.request.get(library);
  expect(response.ok()).toBe(true);
  const { projects }: { projects: { id: string; title: string }[] } = await response.json();
  const found = projects.filter(({ title }) => title === projectTitle);
  expect(found).toHaveLength(1);
  return required(found[0], "the fixture project").id;
}

async function revisions(page: Page, project: string) {
  const response = await page.request.get(`${library}/${project}/files`);
  expect(response.ok()).toBe(true);
  const { files }: { files: { file_name: string; revisions: Revision[] }[] } = await response.json();
  expect(files.map(({ file_name }) => file_name)).toEqual([nativeName]);
  return required(files[0], "the fixture file").revisions;
}

async function native(page: Page, project: string, revision: Revision, bytes: Buffer) {
  const response = await page.request.get(`${library}/${project}/revisions/${revision.id}/original`);
  expect(response.ok()).toBe(true);
  const content = await response.body();
  const parts = unzipSync(content);
  const design: Design = JSON.parse(strFromU8(required(parts["design.json"], "native design")));
  const sha = digest(bytes);
  expect(Object.keys(parts).filter((path) => path.startsWith("files/"))).toEqual([`files/${sha}`]);
  expect(Buffer.from(required(parts[`files/${sha}`], "original STEP attachment"))).toEqual(bytes);
  expect(design.steps[0]).toMatchObject({ type: "import", input: { file: sha } });
  return { design, parts, sha256: digest(content) };
}

async function sketchThenCancelPreview(page: Page) {
  await page.getByRole("button", { name: "Sketch", exact: true }).click();
  await page.getByRole("button", { name: "Start sketch" }).click();
  await page.getByRole("form", { name: "Rectangle" }).getByLabel("Width").fill("16 mm");
  await page.getByRole("form", { name: "Rectangle" }).getByLabel("Height").fill("12 mm");
  await page.getByRole("button", { name: "Finish sketch" }).click();
  await expect(sketch(page)).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(sketch(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await expect(sketch(page)).toBeVisible();
  await ready(page);

  await page.getByRole("button", { name: "Extrude", exact: true }).click();
  await page.getByRole("button", { name: "Sketch 1 · Rectangle", exact: true }).click();
  const depth = page.getByLabel("Depth", { exact: true });
  await depth.fill("18 mm");
  await expect(page.locator("polygon.cad-editor-extrude-outline[data-preview]")).toBeVisible();
  await depth.press("Escape");
  await expect(depth).toHaveCount(0);
  await expect(steps(page).getByRole("button", { name: "Extrude 1", exact: true })).toHaveCount(0);
  // If cancelling had committed any history, undo would no longer remove the sketch.
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(sketch(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await expect(sketch(page)).toBeVisible();
}

async function closeToDraft(page: Page) {
  await page.getByRole("button", { name: "Open…" }).click();
  await expect(draft(page)).toBeVisible();
  await page.reload();
  const resume = page.getByRole("alertdialog", { name: "Resume your changes?" });
  await expect(resume).toContainText(`${nativeName} · Revision 1`);
  await resume.getByRole("button", { name: "Resume editing" }).click();
  await ready(page);
  await expect(sketch(page)).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Unsaved changes" })).toBeVisible();
}

async function saveThroughLostReply(page: Page, project: string) {
  let committed = false;
  const endpoint = `**/library/${project}/files`;
  await page.route(endpoint, async (route) => {
    if (committed || route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    committed = true;
    await route.abort();
  });
  try {
    await page.getByRole("button", { name: "Save revision", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Save design" });
    await expect(dialog.getByRole("alert")).toContainText("The connection to Library was interrupted.");
    expect(committed).toBe(true);
    await dialog.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByText(`${projectTitle} / Revision 2`, { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save revision", exact: true })).toBeDisabled();
  } finally {
    await page.unroute(endpoint);
  }
}

async function reopen(page: Page, parts: Record<string, Uint8Array>) {
  await page.getByRole("button", { name: "Open…" }).click();
  await page.getByRole("button", { name: "From Library" }).click();
  await page.getByRole("button", { name: projectTitle }).click();
  await page.getByRole("button", { name: /^Source assembly\.cad/ }).click();
  await expect(page.getByText(`${projectTitle} / Revision 2`, { exact: true })).toBeVisible();
  await expect(sketch(page)).toBeVisible();
  await ready(page);

  await page.getByRole("button", { name: "Open…" }).click();
  const sourceOnly = Object.fromEntries(Object.entries(parts).filter(([path]) => !/^result[./]/.test(path)));
  expect(Object.keys(sourceOnly)).toHaveLength(2);
  await pickFile(page, "Rebuild without result.cad", Buffer.from(zipSync(sourceOnly)));
  await ready(page);
  await expect(sketch(page)).toBeVisible();
  await expect(page.getByText("2 bodies", { exact: true })).toBeVisible();
  await sketch(page).click();
  await expect(page.getByLabel("Width")).toHaveValue("16 mm");
}

export async function sourceSurvives(page: Page, info: TestInfo, shell: "Workspace" | "Workshop") {
  const bytes = await readFile(sourcePath);
  await page.setViewportSize({ width: 1280, height: 860 });
  await openStep(page, bytes);
  const project = await saveInitial(page);
  const [first] = await revisions(page, project);
  const original = required(first, "initial revision");
  const before = await native(page, project, original, bytes);
  expect(before.design.steps).toHaveLength(1);

  await sketchThenCancelPreview(page);
  await closeToDraft(page);
  await saveThroughLostReply(page, project);
  const history = await revisions(page, project);
  const second = required(history[1], "saved revision");
  expect(history.map(({ parent_revision_id }) => parent_revision_id)).toEqual([null, original.id]);
  expect(second.id).not.toBe(original.id);
  const after = await native(page, project, second, bytes);
  expect(after.design.steps).toHaveLength(2);
  expect(after.design.steps[0]).toEqual(before.design.steps[0]);
  expect(after.design.steps[1]).toMatchObject({ input: { shape: "rectangle", width: "16 mm", height: "12 mm" } });
  expect((await native(page, project, original, bytes)).sha256).toBe(before.sha256);
  await reopen(page, after.parts);
  await info.attach("CAD native source recovery", {
    contentType: "application/json",
    body: JSON.stringify(
      {
        shell,
        browser: page.context().browser()?.version(),
        sourceSha256: digest(bytes),
        revisions: [original, second],
        revisionSha256: [before.sha256, after.sha256],
        bodyCountAfterRebuild: 2,
        widthMm: 16,
      },
      null,
      2,
    ),
  });
}
