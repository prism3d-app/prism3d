import { expect, type Page, test } from "@playwright/test";
import type { ViewportView } from "../shared/web/src/viewport/surface";
import { buildVolumeFile, interceptBuildVolumeJobs, stockProfile } from "./slicer-build-volume-fixture";

const sliceButton = (page: Page) => page.getByRole("button", { name: "Slice", exact: true });
const volumeStatus = (page: Page) => page.getByRole("status").and(page.locator("[data-volume-status]"));
const notice = (page: Page) => page.locator("[data-volume-notice]");
const outsideRows = (page: Page) =>
  page.getByRole("region", { name: "Plates and parts" }).locator("[data-outside-volume]");
const plate = (page: Page, number: string) => page.getByRole("button", { name: `Plate ${number}`, exact: true });
const profile = (page: Page) => page.getByRole("combobox", { name: "Server profile" });
const useU1 = (page: Page) =>
  profile(page).selectOption({ label: "0.20 Standard @Snapmaker U1 (0.4 nozzle) · OrcaSlicer · Snapmaker U1" });

async function expectOutside(page: Page, part: string) {
  const rows = outsideRows(page);
  await expect(rows).toHaveCount(1);
  await expect(rows.getByRole("button", { name: `Select ${part}`, exact: true })).toBeVisible();
  await expect(rows.getByText("Outside", { exact: true })).toBeVisible();
  await expect(notice(page)).toBeVisible();
}

async function checkAssembly(page: Page) {
  const status = volumeStatus(page);
  await expect(status.getByText("Reference only", { exact: true })).toBeVisible();
  await expect(status).toHaveAttribute("tabindex", "0");
  await useU1(page);
  await expectOutside(page, "Offset assembly");
  await expect(sliceButton(page)).toBeDisabled();
  await expect
    .poll(() =>
      page
        .locator("viewport-view")
        .evaluate((view: ViewportView) =>
          view.bodies
            .filter(({ geometry }) => !geometry.lines)
            .map(({ transform, color }) => ({ origin: transform?.[3], marked: color !== undefined })),
        ),
    )
    .toEqual([
      { origin: [10, 10, 0], marked: true },
      { origin: [290, 10, 0], marked: true },
      { origin: [10, 35, 0], marked: false },
    ]);
}

async function checkUnknownTarget(page: Page) {
  await plate(page, "03").click();
  await expectOutside(page, "Tall wedge");
  await expect(sliceButton(page)).toBeDisabled();
  await profile(page).selectOption({ label: "0.20mm Standard @BBL A1M · Bambu Studio · Bambu Lab A1 mini" });
  await expect(volumeStatus(page).getByText("Printer fit is unknown.", { exact: true })).toBeVisible();
  await expect(sliceButton(page)).toBeEnabled();
  await useU1(page);
  await expectOutside(page, "Tall wedge");
  await expect(sliceButton(page)).toBeDisabled();
}

async function undoOverflow(page: Page) {
  await plate(page, "02").click();
  await expect(sliceButton(page)).toBeEnabled();
  await expect(outsideRows(page)).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Select Edge wedge", exact: true }).click();
  await page.getByRole("group", { name: "Part placement" }).getByRole("button", { name: "Move", exact: true }).click();
  const height = page.getByRole("spinbutton", { name: "Z position (millimetres)" });
  await height.fill("290");
  await height.press("Enter");
  await expectOutside(page, "Edge wedge");
  // Edited geometry is intentionally not exportable. Undo restores the original admission, not an edited export.
  await page.getByRole("button", { name: "Undo", exact: true }).press("Enter");
  await expect(outsideRows(page)).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  await expect(sliceButton(page)).toBeEnabled();
}

async function checkPreparedPlate(page: Page, model: string) {
  const prepared = await page.evaluate((xml) => {
    const document = new DOMParser().parseFromString(xml, "application/xml");
    return {
      objects: document.querySelectorAll("resources > object").length,
      build: Array.from(document.querySelectorAll("build > item"), (item) => item.getAttribute("objectid")),
      vertices: Array.from(document.querySelectorAll("mesh vertex"), (vertex) =>
        ["x", "y", "z"].map((axis) => Number.parseFloat(vertex.getAttribute(axis) ?? "")),
      ),
    };
  }, model);
  expect(prepared).toEqual({
    objects: 1,
    build: ["1"],
    vertices: expect.arrayContaining([
      [260.5, 10, 0],
      [270.5, 10, 0],
      [260.5, 20, 0],
      [260.5, 10, 10],
    ]),
  });
  expect(prepared.vertices).toHaveLength(4);
}

/** Run against the same published Slicer in isolation, Workshop and standalone Workspace. */
export async function checkBuildVolume(page: Page) {
  await page.setViewportSize({ width: 1360, height: 800 });
  const sent = await interceptBuildVolumeJobs(page);
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles(buildVolumeFile());
  await page.getByRole("button", { name: "Plates & parts" }).click();
  await test.step("identify XY overflow in a transformed multi-leaf occurrence", () => checkAssembly(page));
  await test.step("show unknown fit rather than applying the U1 limit to another profile", () =>
    checkUnknownTarget(page));
  await test.step("restore boundary contact and original admission after undo", () => undoOverflow(page));
  await test.step("submit only the corrected plate, with its original plate-local geometry", async () => {
    const confirm = page.getByRole("button", { name: "Slice on your Prism3D server", exact: true });
    await sliceButton(page).press("Enter");
    await expect(confirm).toBeFocused();
    expect(sent).toEqual([]);
    await confirm.press("Enter");
    await expect(page.getByRole("link", { name: "Download", exact: true })).toHaveAttribute(
      "download",
      "Plate-2.gcode",
    );
    expect(sent).toHaveLength(1);
    const [upload] = sent;
    if (!upload) throw new Error("Missing plate submission");
    expect(upload.fields).toEqual(["plan", upload.plate]);
    expect(upload.plan).toMatchObject({
      request: {
        printer: { target: stockProfile.target },
        choice: stockProfile.server,
        settings: stockProfile.settings,
      },
      plates: [{ id: upload.plate, encoding: "three_mf" }],
    });
    await checkPreparedPlate(page, upload.model);
    await plate(page, "01").click();
    await expect(sliceButton(page)).toBeDisabled();
    await expect(page.getByRole("link", { name: "Download", exact: true })).toHaveCount(0);
  });
}
