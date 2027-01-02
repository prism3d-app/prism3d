import { createHash } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { expect, type Page } from "@playwright/test";
import { unzipSync } from "fflate";
import { isRecord } from "../shared/web/src/cad/shape";
import { stockOrcaTwoPlates } from "./slicer-orca-model";

async function zippedResults(page: Page) {
  await page.getByRole("button", { name: "Download", exact: true }).click();
  const choose = page.getByRole("dialog", { name: "Download sliced files" });
  const [zip] = await Promise.all([
    page.waitForEvent("download"),
    choose.getByRole("link", { name: /^Download all 2 completed plates/ }).click(),
  ]);
  expect(zip.suggestedFilename()).toBe("sliced-plates.zip");
  await expect(choose).toHaveCount(0);
  const files = unzipSync(new Uint8Array(await buffer(await zip.createReadStream())));
  expect(Object.keys(files)).toEqual(["Plate-1.gcode", "Plate-2.gcode"]);
  return files;
}

async function saveAll(page: Page) {
  await page.getByRole("button", { name: "Save to Library…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Save to Library" });
  await dialog.getByRole("button", { name: /^Save all sliced plates/ }).click();
  await dialog.getByRole("button", { name: /^New project/ }).click();
  await dialog.getByRole("textbox", { name: "Project name" }).fill("Paired blocks");
  await dialog.getByRole("button", { name: "Review save" }).click();
  const [response] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === "/api/slicer/results/save-device"),
    dialog.getByRole("button", { name: "Save to Library", exact: true }).click(),
  ]);
  expect(response.status()).toBe(200);
  const receipt: unknown = await response.json();
  if (!isRecord(receipt)) throw new Error("Missing batch receipt");
  const { project_id: project, source_revision_id: source, revisions } = receipt;
  if (
    typeof project !== "string" ||
    typeof source !== "string" ||
    !Array.isArray(revisions) ||
    revisions.length !== 2
  ) {
    throw new Error("Missing both saved plate revisions and their shared source");
  }
  await expect(dialog.getByRole("link", { name: "Open Plate 01 in Library" })).toBeVisible();
  await expect(dialog.getByRole("link", { name: "Open Plate 02 in Library" })).toBeVisible();
  return { project, source, revisions: revisions as unknown[] };
}

export async function checkNativeBatch(page: Page, run: (page: Page) => Promise<string>) {
  const design = stockOrcaTwoPlates();
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles(design);
  await page.getByRole("button", { name: "Plates & parts" }).click();
  const jobs: string[] = [];
  for (const plate of [1, 2]) {
    await page.getByRole("button", { name: new RegExp(`^Plate 0${plate}`) }).click();
    await page.getByRole("button", { name: "Slice", exact: true }).click();
    jobs.push(await run(page));
    await expect(page.getByRole("button", { name: "Preview", exact: true })).toBeVisible({ timeout: 45_000 });
  }
  const zip = await zippedResults(page);
  const { project, source, revisions } = await saveAll(page);
  const root = `/api/projects/library/${project}/revisions`;
  const original = await page.request.get(`${root}/${source}/original`);
  expect(original.status()).toBe(200);
  expect(await original.body()).toEqual(design.buffer);
  for (const [i, item] of revisions.entries()) {
    if (!isRecord(item) || typeof item["revision_id"] !== "string") throw new Error("Missing exact result revision");
    expect(item["job"]).toBe(jobs[i]);
    const bundled = zip[`Plate-${i + 1}.gcode`];
    if (!bundled) throw new Error("Missing exact ZIP entry");
    const slice = `${root}/${item["revision_id"]}`;
    const [gcode, recipe] = await Promise.all([
      page.request.get(`${slice}/original`),
      page.request.get(`${slice}/server-slice`),
    ]);
    expect(gcode.status()).toBe(200);
    expect(await gcode.body()).toEqual(Buffer.from(bundled));
    expect(recipe.status()).toBe(200);
    expect(await recipe.json()).toMatchObject({
      source: { project, revision: source },
      number: i + 1,
      output_sha256: [...createHash("sha256").update(bundled).digest()],
    });
  }
}
