import { expect, type Page, test } from "@playwright/test";
import type { Design } from "../../../apps/cad/web/src/design/design";
import { writePackage } from "../../../apps/cad/web/src/package/package";
import { expectListedSize } from "../../cad-named-sizes";

const sized: Design = {
  units: "mm",
  parameters: [{ id: "p_wall", name: "wall", kind: "length", value: "2 mm", note: "" }],
  steps: [],
  bodies: [],
};
const library = "/api/projects/library";
const original = `${library}/station/revisions/r2/original`;
const revisions = ["r1", "r2"].map((id) => ({ id, file_name: "Sensor case.cad" }));

async function designFile() {
  const file = await writePackage({ design: sized });
  if (!file) throw new Error("The design is too large");
  return Buffer.from(await file.arrayBuffer());
}

test.beforeEach(async ({ page }) => {
  const answers: Readonly<Record<string, object>> = {
    "/api/session/permissions": { role: "user", profile: "maker", version: 1, printer_ids: null },
    [library]: { projects: [{ id: "station", title: "Weather station" }] },
    [`${library}/station/files`]: { files: [{ id: "f1", revisions }] },
  };
  await page.route("**/api/**", (route) => {
    const json = answers[new URL(route.request().url()).pathname];
    return json
      ? route.fulfill({ json, headers: { "X-Prism3D-Browser-Mode": "personal" } })
      : route.fulfill({ status: 404 });
  });
});

async function chooseDesign(page: Page) {
  await page.getByRole("button", { name: "Weather station" }).click();
  await page.getByRole("button", { name: /Sensor case\.cad/ }).click();
}

async function fromLibrary(page: Page) {
  await page.goto("/workspace/cad?projects=stand-in");
  await page.getByRole("button", { name: "From Library" }).click();
  await chooseDesign(page);
}

for (const [width, height] of [
  [1140, 960],
  [956, 720],
] as const) {
  test(`a design from Library shows its progress, and then its project and revision, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const body = await designFile();
    const sent = Promise.withResolvers<void>();
    await page.route(`**${original}`, async (route) => {
      await sent.promise;
      await route.fulfill({ body });
    });
    await fromLibrary(page);
    await expect(page.getByRole("progressbar", { name: "Opening Sensor case.cad" })).toBeVisible();
    await expect(page.getByText("Sensor case.cad / Weather station / Revision 2")).toBeVisible();
    sent.resolve();
    await expect(page.getByText("Weather station / Revision 2", { exact: true })).toBeVisible();
    await expectListedSize(page, "wall", "2 mm");
    await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  });
}

test("a damaged design from Library can be downloaded as it is, and another one chosen", async ({ page }) => {
  const body = await designFile();
  const damaged = body.subarray(0, 60);
  await page.route(`**${original}`, (route) => route.fulfill({ body: damaged }));
  await fromLibrary(page);
  await expect(page.getByRole("alert")).toContainText("Sensor case.cad can’t be opened.");
  const download = page.waitForEvent("download");
  const link = page.getByRole("link", { name: "Download" });
  await expect(link).toHaveAttribute("download", "Sensor case.cad");
  await link.click();
  // WebKit on Linux saves it without the space.
  expect((await download).suggestedFilename()).toMatch(/^Sensor[ _]case\.cad$/);
  await page.route(`**${original}`, (route) => route.fulfill({ body }));
  await page.getByRole("button", { name: "Choose another file" }).click();
  await chooseDesign(page);
  await expect(page.getByText("Weather station / Revision 2", { exact: true })).toBeVisible();
});

test("a design that is gone from Library never opens", async ({ page }) => {
  await fromLibrary(page);
  await expect(page.getByRole("alert")).toContainText("no longer in Library");
  await expect(page.getByRole("link", { name: "Download" })).toHaveCount(0);
  expect(page.workers()).toEqual([]);
});

for (const [width, height] of [
  [1140, 960],
  [956, 720],
] as const) {
  test(`the keyboard starts editing once someone else has finished, at ${width}`, async ({ page }) => {
    const lock = { held_by: "jordan", expires_at: "2026-12-28T12:00:00Z" };
    let holder: typeof lock | null = lock;
    await page.clock.install();
    await page.setViewportSize({ width, height });
    const body = await designFile();
    await page.route("**/revisions/*/original", (route) => route.fulfill({ body }));
    await page.route("**/api/people/jordan/name", (route) => route.fulfill({ json: { name: "Jordan Lee" } }));
    await page.route("**/files/f1/lock", (route) => route.fulfill({ json: { holder } }));
    await page.route("**/files/f1/lock/*", (route) =>
      holder ? route.fulfill({ status: 409, json: holder }) : route.fulfill({ json: { holder: lock } }),
    );
    await fromLibrary(page);
    const message = page.getByRole("status", { name: "Editing" });
    await expect(message).toContainText("Read only · Jordan Lee is editing Sensor case.");
    const newer = [...revisions, { id: "r3", file_name: "Sensor case.cad" }];
    await page.route(`**${library}/station/files`, (route) =>
      route.fulfill({ json: { files: [{ id: "f1", revisions: newer }] } }),
    );
    holder = null;
    await page.clock.runFor(16_000);
    await expect(message).toContainText("Jordan Lee has finished editing. Revision 3 is the newest.");
    await expect(page.getByText("Weather station / Revision 2", { exact: true })).toBeVisible();
    const start = message.getByRole("button", { name: "Start editing" });
    await start.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByText("Weather station / Revision 3", { exact: true })).toBeVisible();
    await expect(message).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1, name: "CAD" })).toBeFocused();
  });
}
