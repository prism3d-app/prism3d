import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { revisionEditorPath } from "../shared/web/src/library";
import { listing, parts } from "./projects-owner-files";

type Revision = { readonly id: string; readonly parent_revision_id: string | null };

async function history(page: Page, path: string) {
  const response = await page.request.get(path);
  expect(response.ok()).toBe(true);
  return (await response.json()).files as readonly { readonly id: string; readonly revisions: readonly Revision[] }[];
}

async function fixture(page: Page) {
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
  const response = await page.request.post("/api/projects/library", {
    headers: { "X-Prism3D-Upload": "1" },
    multipart: {
      import_id: randomUUID(),
      title: "Slicer save fixture",
      source_url: listing,
      file: { name: "Bracket-save.3mf", mimeType: "model/3mf", buffer },
    },
  });
  expect(response.status()).toBe(201);
  const receipt = await response.json();
  const projectId = String(receipt.id);
  const revisionId = String(receipt.revision_id);
  const path = `/api/projects/library/${projectId}/files`;
  const [file] = await history(page, path);
  if (!file) throw new Error("Missing fixture file");
  return { projectId, revisionId, fileId: file.id, path, buffer };
}

export async function checkSlicerLibrarySave(page: Page) {
  const selected = await fixture(page);
  await page.goto(revisionEditorPath("slicer", selected));
  await page.getByRole("button", { name: "Add plate", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Save a new revision?" });
  const openReview = () => page.getByRole("button", { name: "Save revision", exact: true }).click();
  const confirm = () => dialog.getByRole("button", { name: "Save revision", exact: true }).click();
  await openReview();
  await expect(dialog.getByText("Metadata/plate_1.gcode", { exact: false })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect((await history(page, selected.path))[0]?.revisions).toHaveLength(1);

  const other = `${selected.path}/${selected.fileId}/lock/${randomUUID()}`;
  expect((await page.request.put(other)).ok()).toBe(true);
  await openReview();
  await confirm();
  await expect(dialog.getByRole("alert")).toContainText("Read only");
  await dialog.getByRole("button", { name: "Keep editing" }).click();
  expect((await history(page, selected.path))[0]?.revisions).toHaveLength(1);
  expect((await page.request.delete(other)).ok()).toBe(true);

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
  await expect(page.getByRole("button", { name: "Plate 03", exact: true })).toBeVisible();
}
