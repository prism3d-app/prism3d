import { expect, type Page, test } from "@playwright/test";
import { strToU8, zipSync } from "fflate";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { openStep } from "../../slicer-page";
import { previewDeviceSpeed } from "../../slicer-speed";
import { framePath, previewDeviceFilaments, previewFromDevice } from "../../slicer-toolpath";
import { userSession } from "../session";
import { leavePage, openPage, watchVisits } from "../visits";

const model = `solid test
facet normal 0 0 1
outer loop
vertex 0 0 0
vertex 10 0 0
vertex 0 10 0
endloop
endfacet
endsolid test`;

test.beforeEach(async ({ page }) => {
  await userSession(page);
  await watchVisits(page);
  await page.goto("/workspace/slicer");
});

async function choose(page: Page, name: string, content = model, action = "From this device") {
  const opened = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: action }).click();
  const picker = await opened;
  expect(picker.isMultiple()).toBe(false);
  await picker.setFiles({ name, mimeType: "application/octet-stream", buffer: Buffer.from(content) });
}

test("a file can be replaced after leaving and coming back without uploading either copy", async ({ page }) => {
  // The isolated host reads permissions before mounting the publication.
  await expect(page.getByRole("button", { name: "From this device" })).toBeVisible();
  const unexpected: { method: string; url: string }[] = [];
  page.context().on("request", (request) => {
    const url = new URL(request.url());
    const method = request.method();
    // Discovery is independent of the open file. It may not carry a model or any of its inputs.
    const catalog = method === "GET" && url.pathname === "/api/slicer/profiles" && !url.search;
    if (catalog && request.postDataBuffer() === null) return;
    if (method !== "GET" || url.pathname.startsWith("/api/")) unexpected.push({ method, url: url.href });
  });
  const started = page.waitForEvent("worker");
  await choose(page, "Bracket.stl");
  await page.getByRole("button", { name: "Plates & parts" }).click();
  const first = await started;
  const parts = page.getByRole("list", { name: "Parts on plate 01" });
  await expect(parts.getByText("Bracket.stl", { exact: true })).toBeVisible();
  await leavePage(page);
  await openPage(page);
  await expect(parts.getByText("Bracket.stl", { exact: true })).toBeVisible();
  expect(page.workers()).toEqual([first]);
  const closed = first.waitForEvent("close");
  await page.getByRole("button", { name: "Open…" }).click();
  await closed;
  await choose(page, "Collar.stl");
  await page.getByRole("button", { name: "Plates & parts" }).click();
  await expect(parts.getByText("Collar.stl", { exact: true })).toBeVisible();
  await expect(page.getByText("Bracket.stl", { exact: true })).toHaveCount(0);
  expect(page.workers()).toHaveLength(1);
  expect(unexpected).toEqual([]);
});

test("a STEP solid opens on its own plate with the isolated publication's kernel", async ({ page }) => {
  await openStep(page);
});

interface Kit {
  readonly extraFaces?: string;
  readonly sidecars?: Readonly<Record<string, Uint8Array>>;
}

async function openKit(page: Page, { extraFaces = "", sidecars }: Kit = {}) {
  const mesh = (id: number, name: string, paint: string, extra = "") => `<object id="${id}" name="${name}"><mesh>
    <vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>
    <triangles><triangle v1="0" v2="1" v3="2" ${paint}/>${extra}</triangles></mesh></object>`;
  const plate = (id: number) => `<plate><metadata key="plater_id" value="${id}"/>
    <model_instance><metadata key="object_id" value="${id}"/><metadata key="instance_id" value="0"/></model_instance></plate>`;
  const bytes = zipSync({
    "[Content_Types].xml": strToU8(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`),
    "_rels/.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/main.model"/></Relationships>`),
    "3D/main.model": strToU8(`<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
      <resources>${mesh(1, "Frame", "", extraFaces)}${mesh(2, "Collar", 'paint_seam="C"')}</resources>
      <build><item objectid="1"/><item objectid="2" transform="1 0 0 0 1 0 0 0 1 242 2 0"/></build></model>`),
    "Metadata/model_settings.config": strToU8(`<config>${plate(1)}${plate(2)}</config>`),
    "Metadata/project_settings.config": strToU8(
      JSON.stringify({ printable_area: ["0x0", "200x0", "200x100", "0x100"] }),
    ),
    "Metadata/Slic3r_PE.config": strToU8("layer_height = 0.3"),
    ...sidecars,
  });
  await page
    .getByLabel("Device file")
    .setInputFiles({ name: "Kit.3mf", mimeType: "model/3mf", buffer: Buffer.from(bytes) });
}

function warningPrompt(page: Page) {
  return page.getByRole("region", { name: "Opening with warnings" });
}

async function continueWithWarnings(page: Page) {
  const proceed = warningPrompt(page).getByRole("button", { name: "Continue with warnings" });
  await expect(proceed).toBeEnabled();
  await proceed.press("Enter");
  await expect(warningPrompt(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Plates & parts" }).press("Enter");
}

test("an Orca Precise Seam helper is reported before opening the plate", async ({ page }) => {
  const files = zipSync({
    "[Content_Types].xml": strToU8(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`),
    "_rels/.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/main.model"/></Relationships>`),
    "3D/main.model": strToU8(`<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
      <resources>${[1, 2]
        .map(
          (id) => `<object id="${id}"><mesh><vertices>
        <vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/>
        </vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>`,
        )
        .join("")}
        <object id="3" name="Frame"><components><component objectid="1"/><component objectid="2"/></components></object>
      </resources><build><item objectid="3"/></build></model>`),
    "Metadata/model_settings.config": strToU8(`<config><object id="3">
      <part id="1" subtype="normal_part"/><part id="2" subtype="modifier_part">
        <metadata key="precise_seam_type" value="precise_seam_left"/>
      </part></object></config>`),
  });
  await page.getByLabel("Device file").setInputFiles({
    name: "Precise seam.3mf",
    mimeType: "model/3mf",
    buffer: Buffer.from(files),
  });
  const warning = "Couldn’t read modifier settings for object 3.";
  await expect(warningPrompt(page).getByText(warning)).toBeVisible();
  await expect(page.getByRole("region", { name: "Plates and parts" })).toHaveCount(0);
  await continueWithWarnings(page);
  await expect(page.getByRole("list", { name: "Parts on plate 01" }).getByText("Frame")).toBeVisible();
  await page.getByRole("button", { name: "Review items" }).click();
  await expect(page.getByRole("dialog").getByText(warning)).toBeVisible();
});

test("a two-plate 3MF lists skipped profiles and layer settings but marks only unsupported paint", async ({ page }) => {
  await openKit(page, {
    sidecars: {
      "Metadata/layer_heights_profile.txt": strToU8("object_id=1|0;0.2;2;0.1"),
      "Metadata/custom_gcode_per_layer.xml": strToU8('<plate><code print_z="0.4" type="1"/></plate>'),
    },
  });
  const warning = warningPrompt(page);
  const skipped = warning.locator('[data-notice="settings"]');
  await expect(skipped).toHaveCount(3);
  for (const path of [
    "Metadata/Slic3r_PE.config",
    "Metadata/layer_heights_profile.txt",
    "Metadata/custom_gcode_per_layer.xml",
  ]) {
    await expect(skipped.getByText(path, { exact: true })).toBeVisible();
  }
  await expect(warning.locator('[data-notice="paint"]')).toBeVisible();
  await expect(page.getByRole("region", { name: "Plates and parts" })).toHaveCount(0);
  await continueWithWarnings(page);
  await expect(page.getByRole("listitem").getByText("Frame")).toBeVisible();
  const mark = page.getByRole("button", { name: /^Review warnings for/ });
  await expect(mark).toHaveCount(0);
  await page.getByRole("button", { name: "Plate 02", exact: true }).click();
  await expect(page.getByRole("listitem").getByText("Collar")).toBeVisible();
  await expect(mark).toBeVisible();
  await expect(page.getByRole("button", { name: "Review items" })).toBeVisible();
  const view = page.locator("viewport-view");
  await expect(view.locator("canvas")).toBeVisible();
  await expect
    .poll(() =>
      view.evaluate((element: ViewportView) => element.bodies.find(({ id }) => id === "3mf:1:0")?.transform?.[3]),
    )
    .toEqual([2, 2, 0]);
  expect(await view.evaluate((element: ViewportView) => element.fitBounds)).toEqual([
    [0, 0, 0],
    [200, 100, 0],
  ]);
  await page.getByRole("button", { name: "Plate 01", exact: true }).click();
  await expect
    .poll(() =>
      view.evaluate((element: ViewportView) =>
        element.bodies.filter(({ geometry }) => !geometry.lines).map(({ id }) => id),
      ),
    )
    .toEqual(["3mf:0:0"]);
});

// The 1360 and 1024 layouts minus the shell's expanded sidebar or icon rail.
const workspaces = [
  [1140, 960],
  [956, 720],
] as const;

for (const [width, height] of workspaces) {
  test(`embedded preset filenames are readable on open at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const path = "Metadata/Process_Settings_1.CONFIG";
    await openKit(page, { sidecars: { [path]: strToU8('{"layer_height":"0.08"}') } });
    await expect(warningPrompt(page).getByText(path, { exact: true })).toBeInViewport();
    await continueWithWarnings(page);
    await expect(page.getByRole("listitem").getByText("Frame")).toBeVisible();
  });

  test(`a skipped layer range can be reviewed again by keyboard at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const path = "Metadata/Prusa_Slicer_layer_config_ranges.xml";
    await openKit(page, { sidecars: { [path]: strToU8("<objects/>") } });
    await expect(warningPrompt(page).getByText(path, { exact: true })).toBeInViewport();
    await continueWithWarnings(page);
    const review = page.getByRole("button", { name: "Review items" });
    await expect(review).toBeInViewport();
    await review.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Unreadable items" });
    await expect(dialog.getByText(path, { exact: true })).toBeInViewport();
    const back = dialog.getByRole("button", { name: "Back to plate" });
    await expect(back).toBeFocused();
    await back.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(review).toBeFocused();
    await expect(page.getByRole("listitem").getByText("Frame")).toBeVisible();
  });

  test(`an omitted 3MF face marks the part until file replacement at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: width > 1000 ? "light" : "dark" });
    await openKit(page, { extraFaces: '<triangle v1="0" v2="0" v3="2"/>' });
    const warning = warningPrompt(page);
    await expect(warning.locator('[data-notice="collapsed"]').getByText("3D/main.model")).toBeInViewport();
    await continueWithWarnings(page);
    const parts = page.getByRole("list", { name: "Parts on plate 01" });
    const mark = parts.getByRole("button", { name: "Review warnings for Frame" });
    await expect(mark).toBeInViewport();
    const iconColor = () => mark.evaluate((button) => getComputedStyle(button).color);
    const color = await iconColor();
    await mark.hover();
    await expect(mark).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    expect(await iconColor()).toBe(color);
    await page.getByRole("button", { name: "Dismiss warning" }).press("Enter");
    await expect(page.locator('[data-group="warnings"]')).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Review items" })).toBeFocused();
    await mark.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Unreadable items" });
    await expect(dialog.locator('[data-notice="collapsed"]').getByText("3D/main.model")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(mark).toBeFocused();
    await expect(mark).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    expect(await iconColor()).toBe(color);
    await expect(page.locator('[data-group="warnings"]')).toHaveCount(0);
    await page.getByRole("button", { name: "Open…" }).press("Enter");
    await openKit(page);
    await expect(warning.locator('[data-notice="settings"]')).toBeVisible();
    await expect(warning.locator('[data-notice="collapsed"]')).toHaveCount(0);
    await continueWithWarnings(page);
    await expect(parts.getByText("Frame")).toBeVisible();
    await expect(mark).toHaveCount(0);
  });
}

test("binary G-code has no plate editor and Cancel returns to the picker", async ({ page }) => {
  const accept = await page.getByLabel("Device file").getAttribute("accept");
  expect(accept?.split(",")).toContain(".bgcode");
  await choose(page, "part.bgcode", "GCDE");
  await expect(page.getByRole("alert")).toHaveAttribute("data-error", "sliced");
  await expect(page.getByRole("region", { name: "Plates and parts" })).toHaveCount(0);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("button", { name: "From this device" })).toBeFocused();
});

for (const [width, height] of [
  [1280, 800],
  [768, 1024],
] as const) {
  test(`device G-code shares read-only preview and fits at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await previewFromDevice(page, width < 1024);
  });
}

test("device G-code switches filament colors with the keyboard and resets on replacement", async ({ page }, info) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await previewDeviceFilaments(page, info);
  await page.getByRole("button", { name: "Open…", exact: true }).press("Enter");
  await previewFromDevice(page, false);
});

test("device G-code colors commanded feed with the keyboard and shows a single swatch for constant feed", async ({
  page,
}, info) => {
  await previewDeviceSpeed(page, info);
});

test("Back to files stops a device toolpath whose worker has not loaded", async ({ page }) => {
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.context().route(/\/[^/]*toolpath\.worker[^/]*\.js$/, async (route) => {
    requested.resolve();
    await release.promise;
    await route.abort();
  });
  try {
    await choose(page, "Canceled.gcode", framePath());
    await requested.promise;
    const back = page.getByRole("button", { name: "Back to files" });
    await expect(back).toBeFocused();
    await expect(page.getByRole("progressbar", { name: "Opening preview" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Back to Library" })).toHaveCount(0);
    await back.press("Enter");
    await expect(page.getByRole("button", { name: "From this device" })).toBeFocused();
    await expect(page.getByRole("region", { name: "Toolpath preview" })).toHaveCount(0);
  } finally {
    release.resolve();
  }
});

for (const [body, failure] of [
  ["G90\n;\u0000", "toolpath-invalid"],
  [`;${"x".repeat(65_536)}`, "toolpath-large"],
] as const) {
  test(`device ${failure} offers a replacement without a Library download`, async ({ page }) => {
    await choose(page, "Frame.gcode", body);
    await expect(page.getByRole("alert")).toHaveAttribute("data-error", failure);
    await expect(page.getByRole("link", { name: /Download/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Open another file" })).toBeFocused();
    await choose(page, "Frame.gcode", framePath(), "Open another file");
    await expect(page.getByRole("slider", { name: "Last layer" })).toHaveValue("2");
    await expect(page.getByRole("button", { name: "Open…" })).toBeFocused();
    await expect(page.getByRole("alert")).toHaveCount(0);
  });
}

test("a smaller dark window keeps accepted warnings after a phone-width detour", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 956, height: 720 });
  const degenerate = "facet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 0 0 0\nvertex 0 1 0\nendloop\nendfacet";
  await choose(page, "Plate.stl", model.replace("endsolid test", `${degenerate}\nendsolid test`));
  const mark = page.getByRole("button", { name: /^Review warnings for/ });
  await expect(warningPrompt(page)).toBeInViewport();
  await continueWithWarnings(page);
  await expect(mark).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("button")).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1 })).toBeInViewport();
  await expect(mark).toHaveCount(0);
  await page.setViewportSize({ width: 720, height: 720 });
  await expect(mark).toBeInViewport();
  await expect(warningPrompt(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Review items" })).toBeVisible();
});

test("a damaged STL can be replaced from the refusal card", async ({ page }) => {
  await choose(page, "part.stl", "solid broken");
  await expect(page.getByRole("alert")).toHaveAttribute("data-error", "damaged");
  await expect(page.getByRole("button", { name: "Choose another file" })).toBeFocused();
  await choose(page, "part.stl", model, "Choose another file");
  await page.getByRole("button", { name: "Plates & parts" }).click();
  await expect(page.getByRole("listitem").getByText("part.stl")).toBeVisible();
});

for (const [width, height] of workspaces) {
  test(`the opening card fits a ${width} px workspace`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.locator("slicer-page img").evaluate((image: HTMLImageElement) => image.decode());
    const heading = page.getByRole("heading", { name: "Open in Slicer" });
    await expect(heading).toBeInViewport();
    await expect(page.getByRole("button", { name: "From this device" })).toBeInViewport();
    await choose(page, `${"long".repeat(49)}.stl`, "damaged");
    await expect(page.getByRole("alert")).toBeInViewport();
    await expect(page.getByRole("button", { name: "Cancel" })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  });
}

test("Cancel stops the STEP worker even while its engine is still loading", async ({ page }) => {
  const loading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.context().route("**/*.wasm", async (route) => {
    loading.resolve();
    await release.promise;
    await route.abort();
  });
  try {
    const started = page.waitForEvent("worker");
    await choose(page, "Bracket.stp", "ISO-10303-21;HEADER;ENDSEC;DATA;ENDSEC;END-ISO-10303-21;");
    const worker = await started;
    await loading.promise;
    await expect(page.getByRole("progressbar", { name: "Opening Bracket.stp" })).toBeVisible();
    const stopped = worker.waitForEvent("close");
    await page.getByRole("button", { name: "Cancel" }).click();
    await stopped;
    await expect(page.getByRole("button", { name: "From this device" })).toBeFocused();
    await expect(page.getByRole("alert")).toHaveCount(0);
  } finally {
    release.resolve();
  }
});
