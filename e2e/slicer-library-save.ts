import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { revisionEditorPath } from "../shared/web/src/library";
import { listing, parts } from "./projects-owner-files";

type Revision = {
  readonly id: string;
  readonly parent_revision_id: string | null;
  readonly file_name?: string;
  readonly derivation?: { readonly revision_ids: readonly string[] };
  readonly attribution?: { readonly source_credits?: readonly { readonly user: { readonly source_url?: string } }[] };
};

async function history(page: Page, path: string) {
  const response = await page.request.get(path);
  expect(response.ok()).toBe(true);
  return (await response.json()).files as readonly { readonly id: string; readonly revisions: readonly Revision[] }[];
}

function clip() {
  const model = strFromU8(parts["3D/3dmodel.model"])
    .replace(/<metadata name="Profile[^"]+">.*?<\/metadata>/g, "")
    .replace('name="License"', 'name="LicenseTerms"');
  const buffer = Buffer.from(
    zipSync({
      "[Content_Types].xml": parts["[Content_Types].xml"],
      "_rels/.rels": parts["_rels/.rels"],
      "3D/3dmodel.model": strToU8(model),
      "Metadata/plate_1.gcode": strToU8("G1 X5"),
    }),
  );
  return { name: "Bracket-save.3mf", mimeType: "model/3mf", buffer };
}

const bracket = {
  name: "Convert-me.stl",
  mimeType: "model/stl",
  buffer: Buffer.from(`solid Bracket
facet normal 0 0 1
outer loop
vertex 0 0 0
vertex 5 0 0
vertex 0 5 0
endloop
endfacet
endsolid Bracket
`),
};

async function fixture(page: Page, file = clip(), title = "Slicer save fixture") {
  const response = await page.request.post("/api/projects/library", {
    headers: { "X-Prism3D-Upload": "1" },
    multipart: {
      import_id: randomUUID(),
      title,
      source_url: listing,
      file,
    },
  });
  expect(response.status()).toBe(201);
  const receipt = await response.json();
  const projectId = String(receipt.id);
  const revisionId = String(receipt.revision_id);
  const path = `/api/projects/library/${projectId}/files`;
  const [saved] = await history(page, path);
  if (!saved) throw new Error("Missing fixture file");
  return { projectId, revisionId, fileId: saved.id, path, buffer: file.buffer };
}

export async function checkSlicerLibrarySave(page: Page) {
  const selected = await fixture(page);
  const other = `${selected.path}/${selected.fileId}/lock/${randomUUID()}`;
  expect((await page.request.put(other)).ok()).toBe(true);
  await page.goto(revisionEditorPath("slicer", selected));
  await expect(page.getByRole("status").filter({ hasText: /Read only/ })).toBeVisible();
  const navigator = page.getByRole("button", { name: "Plates & parts" });
  await navigator.click();
  await expect(page.getByRole("button", { name: "Add plate", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Save revision", exact: true })).toBeDisabled();
  await navigator.click();
  const hardware = page.getByRole("region", { name: "Setup" });
  await expect(hardware.getByRole("button", { name: /^Printer: Choose a printer/ })).toBeDisabled();
  expect((await page.request.delete(other)).ok()).toBe(true);
  await page.getByRole("button", { name: "Try editing", exact: true }).click();
  await hardware.getByRole("button", { name: /^Printer: Choose a printer/ }).click();
  const printer = page.getByRole("dialog", { name: "Choose a printer" });
  await printer.getByRole("searchbox").fill("snapmaker u1");
  await printer.getByRole("button", { name: /Snapmaker U1/ }).click();
  await hardware.getByRole("button", { name: "Build plate: Not chosen" }).click();
  await page
    .getByRole("dialog", { name: "Build plate" })
    .getByRole("button", { name: /PEI Steel Plate \(Smooth/ })
    .click();
  await navigator.click();
  await page.getByRole("button", { name: "Add plate", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Save a new revision?" });
  const openReview = () => page.getByRole("button", { name: "Save revision", exact: true }).click();
  const confirm = () => dialog.getByRole("button", { name: "Save revision", exact: true }).click();
  await openReview();
  await expect(dialog.getByText("Metadata/plate_1.gcode", { exact: false })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect((await history(page, selected.path))[0]?.revisions).toHaveLength(1);

  async function saveFrom(parent: string, count: number) {
    await openReview();
    await confirm();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("status").getByText("Saved to Library", { exact: true })).toBeVisible();
    const [file] = await history(page, selected.path);
    expect(file?.id).toBe(selected.fileId);
    expect(file?.revisions).toHaveLength(count);
    const saved = file?.revisions.at(-1);
    expect(saved?.parent_revision_id).toBe(parent);
    if (!saved) throw new Error("No Library receipt");
    return saved.id;
  }

  const first = await saveFrom(selected.revisionId, 2);
  await expect(page.getByRole("button", { name: "Discard changes", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Add plate", exact: true }).click();
  const second = await saveFrom(first, 3);
  const original = (revision: string) =>
    page.request.get(`/api/projects/library/${selected.projectId}/revisions/${revision}/original`);
  expect(await (await original(selected.revisionId)).body()).toEqual(selected.buffer);
  expect(Object.keys(unzipSync(await (await original(second)).body()))).not.toContain("Metadata/plate_1.gcode");
  await page.goto(revisionEditorPath("slicer", { ...selected, revisionId: second }));
  await navigator.click();
  await expect(page.getByRole("button", { name: "Plate 03", exact: true })).toBeVisible();
  await navigator.click();
  await expect(hardware.getByRole("button", { name: "Printer: Snapmaker U1" })).toBeVisible();
  await expect(hardware.getByRole("button", { name: /^Build plate: .*Smooth/ })).toBeVisible();
  await expect(page.locator("[data-build-plate-label]")).toContainText(/Smooth.*270 × 270 mm/);
}

export async function checkSlicerConversion(page: Page) {
  const project = await fixture(page, clip(), "Slicer conversion fixture");
  const imported = await page.request.post(project.path, {
    headers: { "X-Prism3D-Upload": "1" },
    multipart: { save_id: randomUUID(), source_url: listing, file: bracket },
  });
  expect(imported.status()).toBe(201);
  const source = await imported.json();
  const selected = { ...project, fileId: String(source.file_id), revisionId: String(source.revision_id) };
  await page.goto(revisionEditorPath("slicer", selected));
  await page.getByRole("button", { name: "Save 3MF…", exact: true }).click();
  await page.getByRole("button", { name: "Save as 3MF", exact: true }).click();
  await expect(page.getByText("Saved to Library", { exact: true })).toBeVisible();
  const files = await history(page, selected.path);
  const derived = files.flatMap(({ revisions }) => revisions).find(({ file_name }) => file_name === "Convert-me.3mf");
  expect(derived).toMatchObject({
    file_name: "Convert-me.3mf",
    parent_revision_id: null,
    derivation: { revision_ids: [selected.revisionId] },
    attribution: {
      source_credits: expect.arrayContaining([
        expect.objectContaining({
          user: expect.objectContaining({ source_url: listing }),
        }),
      ]),
    },
  });
  const original = await page.request.get(
    `/api/projects/library/${selected.projectId}/revisions/${selected.revisionId}/original`,
  );
  expect(await original.body()).toEqual(bracket.buffer);
}

export async function checkSlicerDeviceSave(page: Page) {
  const projectName = "Explicit Slicer device project";
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles(bracket);
  const open = () => page.getByRole("button", { name: "Save 3MF…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Save to Library", exact: true });
  const chooseNew = async () => {
    await open();
    await dialog.getByRole("button", { name: /New project/ }).click();
    await dialog.getByLabel("Project name").fill(projectName);
    await dialog.getByRole("button", { name: "Review save" }).click();
    await expect(dialog.getByRole("heading", { name: `Save to ${projectName}?` })).toBeVisible();
  };
  await chooseNew();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  const projects = async () =>
    (await (await page.request.get("/api/projects/library")).json()).projects as { id: string; title: string }[];
  expect((await projects()).some(({ title }) => title === projectName)).toBe(false);
  await chooseNew();
  await dialog.getByRole("button", { name: "Save to project" }).click();
  await expect(page.getByText("Saved to Library", { exact: true })).toBeVisible();
  const found = (await projects()).filter(({ title }) => title === projectName);
  expect(found).toHaveLength(1);
  const [project] = found;
  const files = await history(page, `/api/projects/library/${project?.id}/files`);
  expect(files).toHaveLength(1);
  expect(files[0]?.revisions[0]).toMatchObject({ file_name: "Convert-me.3mf", parent_revision_id: null });
  await expect(page.getByRole("button", { name: "Save revision", exact: true })).toBeDisabled();

  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles({ ...bracket, name: "Second.stl" });
  await open();
  await dialog.getByRole("button", { name: /Existing project/ }).click();
  await dialog.getByRole("button", { name: new RegExp(projectName) }).click();
  await dialog.getByRole("button", { name: "Save to project" }).click();
  await expect(page.getByText("Saved to Library", { exact: true })).toBeVisible();
  expect((await projects()).filter(({ title }) => title === projectName)).toHaveLength(1);
  const revisedProject = await history(page, `/api/projects/library/${project?.id}/files`);
  expect(revisedProject.flatMap(({ revisions }) => revisions.map(({ file_name }) => file_name)).sort()).toEqual([
    "Convert-me.3mf",
    "Second.3mf",
  ]);
}
