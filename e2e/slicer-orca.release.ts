import { createHash } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { expect, type Page, test } from "@playwright/test";
import { isRecord } from "../shared/web/src/cad/shape";
import type { ViewportView } from "../shared/web/src/viewport/surface";
import { enroll } from "./owner-passkey";
import { download } from "./projects-owner-files";
import { expectPrivateSlicer } from "./projects-release-storage";
import { required } from "./required";
import { expectLogin, setUpWorkshop } from "./sign-in";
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
  const layer = page.getByRole("slider", { name: "Layer" });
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
  for (const [index, model] of stockOrcaModels().entries()) {
    await test.step(model.name, async () => {
      await page.getByLabel("Device file").setInputFiles(model);
      await page.getByRole("button", { name: "Slice", exact: true }).click();
      const confirm = page.getByRole("button", { name: "Slice on your Prism3D server" });
      await expect(confirm).toBeVisible();
      expect(actions).toEqual(Array.from({ length: index }, () => jobRoot));
      const submitted = page.waitForResponse(
        (response) => response.request().method() === "POST" && new URL(response.url()).pathname === jobRoot,
      );
      await confirm.click();
      const reply = await submitted;
      expect(reply.status()).toBe(200);
      const job: unknown = await reply.json();
      await checkResult(page, jobId(job), version);
      await page.getByRole("button", { name: "Open…" }).click();
    });
  }
  expect(actions).toEqual([jobRoot, jobRoot]);
});
