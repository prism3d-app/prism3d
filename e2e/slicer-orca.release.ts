import { createHash, randomUUID } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { expect, type Page, test } from "@playwright/test";
import { isRecord } from "../shared/web/src/cad/shape";
import { type RevisionSelection, revisionEditorPath } from "../shared/web/src/library";
import type { ViewportView } from "../shared/web/src/viewport/surface";
import { enroll } from "./owner-passkey";
import { download, listing } from "./projects-owner-files";
import { expectPrivateSlicer } from "./projects-release-storage";
import { required } from "./required";
import { expectLogin, setUpWorkshop } from "./sign-in";
import { checkNativeBatch } from "./slicer-orca-batch";
import { saveDeviceResult } from "./slicer-orca-device";
import { stockOrcaModels } from "./slicer-orca-model";

const slicer = "/workspace/slicer";
const jobRoot = "/api/slicer/jobs";

async function enter(page: Page) {
  await expectPrivateSlicer(page);
  if (process.env["COMPOSE_PROJECT_NAME"]?.startsWith("prism3d-e2e-orca-workspace-")) {
    const code = required(process.env["PROJECTS_SETUP_CODE"], "the disposable Workspace setup code");
    await expectLogin(page, slicer);
    await enroll(page, "Set up", "Ada", code);
  } else {
    const code = required(process.env["PRISM3D_E2E_COMPOSED_SETUP_CODE"], "the disposable Workshop setup code");
    await setUpWorkshop(page, code);
    await page.goto(slicer);
  }
  await expect(page).toHaveURL(slicer);
  await expect(page.getByRole("heading", { name: "Slicer", exact: true })).toBeVisible();
}

async function availableVersion(page: Page) {
  let available: unknown = null;
  await expect
    .poll(
      async () => {
        const response = await page.request.get("/api/slicer/profiles");
        available = (await response.json()) as unknown;
        return { status: response.status(), profiles: available };
      },
      { timeout: 45_000 },
    )
    .toMatchObject({
      status: 200,
      profiles: [
        {
          server: "orca_slicer",
          preview: "orca_u1_deposition",
          target: { maker: "other", model: "Snapmaker U1", nozzle_microns: 400 },
        },
      ],
    });
  const offer: unknown = Array.isArray(available) ? available[0] : undefined;
  const version = isRecord(offer) ? offer["version"] : undefined;
  if (typeof version !== "string") throw new Error("The qualified stock profile has no runtime version");
  const [vendor, digest] = version.split("+");
  expect(vendor).toBe("2.5.5");
  expect(digest?.length).toBe(64);
  return version;
}

function jobId(reply: unknown) {
  if (!isRecord(reply) || !isRecord(reply["request"])) throw new Error("Missing slice job");
  const id = reply["request"]["id"];
  if (typeof id !== "string") throw new Error("Missing slice job ID");
  return encodeURIComponent(id);
}

function resultFrom(value: unknown) {
  if (!isRecord(value) || !Array.isArray(value["plates"])) throw new Error("Missing slice result");
  const [plate]: unknown[] = value["plates"];
  if (!isRecord(plate) || !isRecord(plate["state"])) throw new Error("Missing plate state");
  const result = plate["state"]["sliced"];
  if (!isRecord(result)) throw new Error("The plate did not slice");
  return result;
}

async function checkPreview(page: Page) {
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  const layer = page.getByRole("slider", { name: "Last layer" });
  await expect(layer).toHaveValue("15", { timeout: 30_000 });
  await expect(layer).toHaveAttribute("aria-valuetext", "Layer 15 of 15, Z 3.05 mm");
  await layer.press("Home");
  await expect(layer).toHaveAttribute("aria-valuetext", "Layer 1 of 15, Z 0.25 mm");
  const points = await page
    .locator("viewport-view")
    .evaluate((view: ViewportView) => view.bodies.flatMap(({ geometry }) => Array.from(geometry.points)));
  const x = points.filter((_, index) => index % 3 === 0);
  const y = points.filter((_, index) => index % 3 === 1);
  // The vendor's startup purge must not appear in this bounded model projection.
  expect(Math.min(...x)).toBeGreaterThanOrEqual(33);
  expect(Math.max(...x)).toBeLessThanOrEqual(43);
  expect(Math.min(...y)).toBeGreaterThanOrEqual(27);
  expect(Math.max(...y)).toBeLessThanOrEqual(35);
  expect(Math.max(...x) - Math.min(...x)).toBeGreaterThan(9);
}

async function checkResult(page: Page, id: string, version: string) {
  const ready = page.getByRole("button", { name: "Preview", exact: true });
  await expect(ready).toBeVisible({ timeout: 45_000 });
  const status = await page.request.get(`${jobRoot}/${id}`);
  expect(status.status()).toBe(200);
  const value: unknown = await status.json();
  expect(value).toMatchObject({ phase: "sliced", server: "orca_slicer", version });
  const result = resultFrom(value);
  const file = await download(page, "Download");
  expect(file.suggestedFilename()).toBe("Plate-1.gcode");
  const bytes = await buffer(await file.createReadStream());
  expect(result).toMatchObject({
    checksum: [...createHash("sha256").update(bytes).digest()],
    size: bytes.length,
    summary: { format: "gcode" },
  });
  await checkPreview(page);
  return bytes;
}

type Model = ReturnType<typeof stockOrcaModels>[number];

async function librarySource(page: Page, model: Model): Promise<RevisionSelection> {
  const created = await page.request.post("/api/projects/library", {
    headers: { "X-Prism3D-Upload": "1" },
    multipart: { import_id: randomUUID(), title: "Orca fixture", source_url: listing, file: model },
  });
  expect(created.status()).toBe(201);
  const project: unknown = await created.json();
  if (!isRecord(project) || typeof project["id"] !== "string" || typeof project["revision_id"] !== "string") {
    throw new Error("Missing exact Library source");
  }
  const files = await page.request.get(`/api/projects/library/${project["id"]}/files`);
  expect(files.status()).toBe(200);
  const history: unknown = await files.json();
  const file: unknown = isRecord(history) && Array.isArray(history["files"]) ? history["files"][0] : undefined;
  if (!isRecord(file) || typeof file["id"] !== "string") throw new Error("Missing source file");
  return { projectId: project["id"], revisionId: project["revision_id"], fileId: file["id"] };
}

async function submitPlate(page: Page) {
  const submitted = page.waitForResponse(
    (response) => response.request().method() === "POST" && new URL(response.url()).pathname === jobRoot,
  );
  await page.getByRole("button", { name: "Slice on your Prism3D server" }).click();
  const reply = await submitted;
  expect(reply.status()).toBe(200);
  const job: unknown = await reply.json();
  return jobId(job);
}

async function saveLibraryResult(page: Page, version: string, model: Model) {
  const source = await librarySource(page, model);
  await page.goto(revisionEditorPath("slicer", source));
  await page.getByRole("button", { name: "Slice", exact: true }).click();
  const job = await submitPlate(page);
  const bytes = await checkResult(page, job, version);
  const writes = observeActions(page);
  const openSave = page.getByRole("button", { name: "Save sliced file", exact: true });
  await openSave.click();
  const dialog = page.getByRole("dialog", { name: "Save sliced file" });
  const confirm = dialog.getByRole("button", { name: "Save revision", exact: true });
  await expect(confirm).toBeFocused();
  await confirm.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(openSave).toBeFocused();
  expect(writes).toEqual([]);
  await openSave.click();
  await expect(confirm).toBeFocused();
  const result = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/slicer/results/save",
  );
  await confirm.click();
  const saved = await result;
  expect(saved.status()).toBe(200);
  const revision = await readSavedRevision(saved, job);
  const detail = `/workspace/library/projects/${source.projectId}#revision-${revision}`;
  await expect(dialog.getByRole("link", { name: "Open in Library" })).toHaveAttribute("href", detail);
  await dialog.getByRole("link", { name: "Open in Library" }).click();
  await expect(page).toHaveURL(detail);
  await expect(page.locator(`[id="revision-${revision}"]`)).toBeVisible();

  const root = `/api/projects/library/${source.projectId}/revisions`;
  const sliced = await page.request.get(`${root}/${revision}/original`);
  expect(sliced.status()).toBe(200);
  expect(await sliced.body()).toEqual(bytes);
  const recipe = await page.request.get(`${root}/${revision}/server-slice`);
  expect(recipe.status()).toBe(200);
  expect(await recipe.json()).toMatchObject({
    source: { project: source.projectId, file: source.fileId, revision: source.revisionId },
    engine_version: version,
    target: { model: "Snapmaker U1", nozzle_microns: 400 },
    settings: { slicer: "orca_slicer" },
    output_format: "gcode",
    output_bytes: bytes.length,
    output_sha256: [...createHash("sha256").update(bytes).digest()],
  });
  const original = await page.request.get(`${root}/${source.revisionId}/original`);
  expect(original.status()).toBe(200);
  expect(await original.body()).toEqual(model.buffer);
  return { source, revision };
}

async function readSavedRevision(saved: { json(): Promise<unknown> }, job: string) {
  const value = await saved.json();
  const entries = isRecord(value) ? value["revisions"] : undefined;
  const first: unknown = Array.isArray(entries) ? entries[0] : undefined;
  if (!isRecord(first) || first["job"] !== job || typeof first["revision_id"] !== "string") {
    throw new Error("Missing saved slice revision");
  }
  return first["revision_id"];
}

async function resliceLibrary(page: Page, source: RevisionSelection, earlier: string) {
  await page.goto(revisionEditorPath("slicer", source));
  await page.getByRole("button", { name: "Slice", exact: true }).click();
  const job = await submitPlate(page);
  await expect(page.getByRole("button", { name: "Preview", exact: true })).toBeVisible({ timeout: 45_000 });
  await page.getByRole("button", { name: "Save sliced file", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Save sliced file" });
  await dialog.getByRole("button", { name: "Compare slices", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Compare slices" })).toBeVisible();
  await expect(dialog.locator("dt").filter({ hasText: "SHA-256" })).toBeVisible();
  await dialog.getByRole("button", { name: "Back to review" }).click();

  const [saved] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === "/api/slicer/results/save"),
    dialog.getByRole("button", { name: "Save revision", exact: true }).click(),
  ]);
  expect(saved.status()).toBe(200);
  const later = await readSavedRevision(saved, job);
  expect(later).not.toBe(earlier);
  const listing = await page.request.get(`/api/projects/library/${source.projectId}/files`);
  expect(listing.status()).toBe(200);
  expect(await listing.json()).toMatchObject({
    files: expect.arrayContaining([
      expect.objectContaining({
        kind: "sliced",
        revisions: [
          expect.objectContaining({ id: earlier, parent_revision_id: null }),
          expect.objectContaining({ id: later, parent_revision_id: earlier }),
        ],
      }),
    ]),
  });
}

function observeActions(page: Page) {
  const actions: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== "GET" && /^\/api\/(?:slicer|projects|printers|production)(?:\/|$)/.test(path)) {
      actions.push(path);
    }
  });
  return actions;
}

test("the packaged editor slices and previews the exact private stock Orca result", async ({ page }) => {
  await enter(page);
  const version = await availableVersion(page);
  const actions = observeActions(page);
  const models = stockOrcaModels();
  let deviceProject: string | undefined;
  for (const [index, model] of models.entries()) {
    await test.step(model.name, async () => {
      await page.getByLabel("Device file").setInputFiles(model);
      await page.getByRole("button", { name: "Slice", exact: true }).click();
      const confirm = page.getByRole("button", { name: "Slice on your Prism3D server" });
      await expect(confirm).toBeVisible();
      expect(actions).toHaveLength(index * 2);
      const job = await submitPlate(page);
      const output = await checkResult(page, job, version);
      await expect(page.getByRole("button", { name: "Save sliced file", exact: true })).toHaveCount(0);
      deviceProject = await saveDeviceResult(page, version, model, output, deviceProject);
      expect(actions.slice(index * 2)).toEqual([jobRoot, "/api/slicer/results/save-device"]);
      await page.getByRole("button", { name: "Open…" }).click();
    });
  }
  const plain = models.find(({ mimeType }) => mimeType === "model/3mf");
  if (!plain) throw new Error("Missing the Library model fixture");
  const { source, revision } = await test.step("save a Library slice without modifying the input", () =>
    saveLibraryResult(page, version, plain));
  await test.step("compare and save a new revision of the same sliced file", () =>
    resliceLibrary(page, source, revision));
  await test.step("download and save both plates from one device source", () => checkNativeBatch(page, submitPlate));
});
