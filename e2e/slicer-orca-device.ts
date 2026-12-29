import { expect, type Page } from "@playwright/test";
import { isRecord } from "../shared/web/src/cad/shape";
import type { stockOrcaModels } from "./slicer-orca-model";

const projectTitle = "Device slice proof";
type Model = ReturnType<typeof stockOrcaModels>[number];
type Saved = { project: string; source: string; result: string };

function pairedReceipt(value: unknown): Saved {
  if (!isRecord(value)) throw new Error("Missing paired Library receipt");
  const { project_id: project, source_revision_id: source, revisions } = value;
  const first: unknown = Array.isArray(revisions) ? revisions[0] : undefined;
  const result = isRecord(first) ? first["revision_id"] : undefined;
  if (typeof project !== "string" || typeof source !== "string" || typeof result !== "string" || source === result) {
    throw new Error("Missing the exact source or result revision");
  }
  return { project, source, result };
}

async function checkPair(
  page: Page,
  { project, source, result }: Saved,
  model: Model,
  output: Buffer,
  version: string,
) {
  const revisions = `/api/projects/library/${project}/revisions`;
  const [original, sliced, recipe] = await Promise.all([
    page.request.get(`${revisions}/${source}/original`),
    page.request.get(`${revisions}/${result}/original`),
    page.request.get(`${revisions}/${result}/server-slice`),
  ]);
  for (const response of [original, sliced, recipe]) expect(response.status()).toBe(200);
  expect(await original.body()).toEqual(model.buffer);
  expect(await sliced.body()).toEqual(output);
  expect(await recipe.json()).toMatchObject({ source: { project, revision: source }, engine_version: version });
}

export async function saveDeviceResult(page: Page, version: string, model: Model, output: Buffer, existing?: string) {
  const opener = page.getByRole("button", { name: "Save to Library…", exact: true });
  const dialog = page.getByRole("dialog", { name: "Save to Library" });
  const first = dialog.getByRole("button", { name: /^Existing project/ });
  await opener.click();
  await expect(first).toBeFocused();
  await first.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();

  await opener.click();
  if (existing) {
    await first.click();
    await dialog.getByRole("button", { name: new RegExp(`^${projectTitle}`) }).click();
  } else {
    await dialog.getByRole("button", { name: /^New project/ }).click();
    await dialog.getByRole("textbox", { name: "Project name" }).fill(projectTitle);
    await dialog.getByRole("button", { name: "Review save" }).click();
  }
  const confirm = dialog.getByRole("button", { name: "Save to Library", exact: true });
  await expect(confirm).toBeFocused();
  const pending = page.waitForResponse((response) => {
    const path = new URL(response.url()).pathname;
    return response.request().method() === "POST" && path === "/api/slicer/results/save-device";
  });
  await confirm.click();
  const response = await pending;
  expect(response.status()).toBe(200);
  const saved = pairedReceipt(await response.json());
  if (existing) expect(saved.project).toBe(existing);
  const href = `/workspace/library/projects/${saved.project}#revision-${saved.result}`;
  await expect(dialog.getByRole("link", { name: "Open in Library" })).toHaveAttribute("href", href);
  await checkPair(page, saved, model, output, version);
  await dialog.getByRole("button", { name: "Done" }).click();
  return saved.project;
}
