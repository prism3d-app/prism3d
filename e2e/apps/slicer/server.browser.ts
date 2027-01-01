import { createHash } from "node:crypto";
import { expect, type Page, type Route, test } from "@playwright/test";
import { strToU8, zipSync } from "fflate";
import { stockU1 } from "../../../apps/slicer/web/src/toolpath/__tests__/stock-u1";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { userSession } from "../session";

const target = { maker: "other", model: "Snapmaker U1", nozzle_microns: 400 };
const settings = {
  slicer: "orca_slicer",
  profiles: {
    printer: "Snapmaker U1 (0.4 nozzle)",
    process: "0.20 Standard @Snapmaker U1 (0.4 nozzle)",
    filaments: ["Generic PLA @U1 0.4 nozzle"],
    overrides: {},
  },
};
const offer = {
  server: "orca_slicer",
  version: `2.5.5+${"a".repeat(64)}`,
  preview: "orca_u1_deposition",
  target,
  settings,
};
const attempt = "28b3e739-0500-4c58-adb5-79e6a128a469";
const paths = "/api/slicer/jobs";

function checksum(bytes: Uint8Array) {
  return [...createHash("sha256").update(bytes).digest()];
}

function tetrahedron(withWarning = false) {
  const corners = [
    [10, 10, 0],
    [20, 10, 0],
    [10, 20, 0],
    [10, 10, 10],
  ];
  const faces = [
    [0, 2, 1],
    [0, 1, 3],
    [0, 3, 2],
    [1, 2, 3],
  ];
  const bytes = Buffer.alloc(84 + 50 * faces.length);
  bytes.writeUInt32LE(faces.length, 80);
  faces.forEach((face, triangle) => {
    face
      .flatMap((corner) => corners[corner] ?? [])
      .forEach((coordinate, index) => {
        bytes.writeFloatLE(coordinate, 84 + 50 * triangle + 12 + 4 * index);
      });
  });
  // A first-facet attribute warns without making the STL unreadable.
  if (withWarning) bytes.writeUInt16LE(1, 84 + 48);
  return bytes;
}

async function open(page: Page, { withProjects = false, withWarning = false } = {}) {
  await userSession(page);
  await page.goto(withProjects ? "/workspace/slicer?projects=stand-in" : "/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles({
    name: "Wedge.stl",
    mimeType: "model/stl",
    buffer: tetrahedron(withWarning),
  });
  if (withWarning) {
    const warnings = page.getByRole("region", { name: "Opening with warnings" });
    await warnings.getByRole("button", { name: "Continue with warnings" }).press("Enter");
  }
  await page.getByRole("button", { name: "Plates & parts" }).click();
  await expect(page.getByRole("region", { name: "Plates and parts" })).toBeVisible();
}

function offerStock(page: Page) {
  return page.route("**/api/slicer/profiles", (route) => route.fulfill({ json: [offer] }));
}

async function submitted(route: Route, encoding: "stl" | "three_mf" = "stl") {
  const request = route.request();
  const bytes = request.postDataBuffer();
  const contentType = request.headers()["content-type"];
  if (!bytes || !contentType) throw new Error("The slice needs one multipart plate");
  const data = await new Response(new Uint8Array(bytes), { headers: { "content-type": contentType } }).formData();
  const metadata = data.get("plan");
  if (typeof metadata !== "string") throw new Error("Missing slice plan");
  const plan = JSON.parse(metadata);
  expect(request.method()).toBe("POST");
  expect(request.headers()["x-prism3d-upload"]).toBe("1");
  expect(plan.request).toMatchObject({ printer: { target }, choice: offer.server, settings });
  const [plate] = plan.plates;
  expect([...data.keys()]).toEqual(["plan", plate.id]);
  const file = data.get(plate.id);
  if (!(file instanceof Blob)) throw new Error("The selected plate is missing");
  const prepared = Buffer.from(await file.arrayBuffer());
  expect(plate).toMatchObject({ encoding, input_bytes: prepared.length, checksum: checksum(prepared) });
  if (encoding === "stl") expect(prepared.readUInt32LE(80)).toBe(4);
  else expect(prepared.subarray(0, 2).toString()).toBe("PK");
  return { id: String(plan.request.id), plate: String(plate.id) };
}

function job(id: string, plate: string, state: unknown) {
  return { request: { id }, attempt, server: offer.server, version: offer.version, plates: [{ id: plate, state }] };
}

async function openTwoPlates(page: Page) {
  const entries = [1, 2];
  const mesh = `<mesh><vertices><vertex x="10" y="10" z="0"/><vertex x="20" y="10" z="0"/>
    <vertex x="10" y="20" z="0"/><vertex x="10" y="10" z="10"/></vertices><triangles>
    <triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="1" v3="3"/>
    <triangle v1="0" v2="3" v3="2"/><triangle v1="1" v2="2" v3="3"/></triangles></mesh>`;
  const model = (id: number) => `<object id="${id}">${mesh}</object>`;
  const plate = (id: number) => `<plate><metadata key="plater_id" value="${id}"/>
    <model_instance><metadata key="object_id" value="${id}"/><metadata key="instance_id" value="0"/></model_instance></plate>`;
  const buffer = Buffer.from(
    zipSync({
      "[Content_Types].xml": strToU8(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`),
      "_rels/.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/main.model"/></Relationships>`),
      "3D/main.model": strToU8(`<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
      <resources>${entries.map(model).join("")}</resources>
      <build><item objectid="1"/><item objectid="2" transform="1 0 0 0 1 0 0 0 1 270 17 0"/></build></model>`),
      "Metadata/model_settings.config": strToU8(`<config>${entries.map(plate).join("")}</config>`),
      "Metadata/project_settings.config": strToU8(
        JSON.stringify({ printable_area: ["0x0", "200x0", "200x100", "0x100"] }),
      ),
    }),
  );
  await userSession(page);
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles({ name: "Two plates.3mf", mimeType: "model/3mf", buffer });
  await page.getByRole("button", { name: "Plates & parts" }).click();
}

test("opening and dismissing server-slice consent do not upload a plate", async ({ page }, info) => {
  const writes: string[] = [];
  await offerStock(page);
  await page.route(`**${paths}`, (route) => {
    writes.push(route.request().method());
    return route.fulfill({ status: 500 });
  });
  await open(page);
  const slice = page.getByRole("button", { name: "Slice", exact: true });
  await page.getByRole("button", { name: "Plates & parts" }).click();
  const profile = page.getByRole("combobox", { name: "Server profile" });
  await expect(profile).toHaveValue("0");
  await page.screenshot({ path: info.outputPath("profile-standard.png") });
  await page.getByRole("button", { name: "Full", exact: true }).press("Enter");
  await expect(page.getByRole("button", { name: "Return to model" })).toBeFocused();
  await expect(profile).toHaveValue("0");
  await page.screenshot({ path: info.outputPath("profile-full.png") });
  await slice.click();
  const confirmation = page.getByRole("button", { name: "Slice on your Prism3D server" });
  await expect(confirmation).toBeFocused();
  await expect(page.getByRole("region", { name: "Server slicing" })).toBeVisible();
  await confirmation.press("Escape");
  await expect(confirmation).toHaveCount(0);
  await expect(slice).toBeFocused();
  expect(writes).toEqual([]);
});

test("Escape inside Review items closes only the dialog before it can dismiss server consent", async ({ page }) => {
  const writes: string[] = [];
  await offerStock(page);
  await page.route(`**${paths}`, (route) => {
    writes.push(route.request().method());
    return route.fulfill({ status: 500 });
  });
  await open(page, { withWarning: true });
  const slice = page.getByRole("button", { name: "Slice", exact: true });
  await slice.press("Enter");
  const consent = page.getByRole("button", { name: "Slice on your Prism3D server" });
  await expect(consent).toBeFocused();
  const review = page.getByRole("button", { name: "Review items" });
  await review.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Unreadable items" });
  const back = dialog.getByRole("button", { name: "Back to plate" });
  await expect(back).toBeFocused();
  await back.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(review).toBeFocused();
  await expect(consent).toBeVisible();
  await review.press("Escape");
  await expect(consent).toHaveCount(0);
  await expect(slice).toBeFocused();
  expect(writes).toEqual([]);
});

test("a confirmed slice uploads one checked plate, reports progress and previews the exact result", async ({
  page,
}) => {
  const advance = Promise.withResolvers<void>();
  const result = {
    size: Buffer.byteLength(stockU1),
    checksum: checksum(Buffer.from(stockU1)),
    summary: {
      format: "gcode",
      estimates: {
        print_seconds: 5_040,
        filaments: [{ total_milligrams: 42_000, support_milligrams: 3_000, purge_milligrams: null }],
      },
      messages: [{ level: "warning", text: "Thin detail was skipped." }],
    },
  };
  await offerStock(page);
  await page.route(`**${paths}`, async (route) => {
    const { id, plate } = await submitted(route);
    await page.route(`**${paths}/${id}`, async (status) => {
      await advance.promise;
      await status.fulfill({ json: job(id, plate, { sliced: result }) });
    });
    await page.route(`**${paths}/${id}/${plate}/download`, (download) =>
      download.fulfill({ body: stockU1, headers: { "content-disposition": "attachment" } }),
    );
    await route.fulfill({ json: job(id, plate, { running: 40 }) });
  });
  await open(page);
  try {
    await page.getByRole("button", { name: "Slice", exact: true }).click();
    await page.getByRole("button", { name: "Slice on your Prism3D server" }).click();
    await expect(page.getByRole("progressbar", { name: "Slicing progress" })).toHaveAttribute("value", "40");
  } finally {
    advance.resolve();
  }
  const link = page.getByRole("link", { name: "Download" });
  await expect(link).toHaveAttribute("download", "Plate-1.gcode");
  const destination = await link.getAttribute("href");
  const actions = page.getByRole("button", { name: "Actions for Wedge.stl" });
  await actions.press("Enter");
  await page.getByRole("menuitem", { name: "Lock", exact: true }).press("Enter");
  await expect(page.getByRole("button", { name: "Select Wedge.stl" })).toHaveAccessibleDescription("Locked");
  await expect(link).toHaveAttribute("href", destination ?? "");
  await actions.press("Control+z");
  await expect(page.getByRole("button", { name: "Select Wedge.stl" })).not.toHaveAccessibleDescription("Locked");
  await expect(link).toHaveAttribute("href", destination ?? "");
  await actions.press("Control+Shift+z");
  await expect(link).toHaveAttribute("href", destination ?? "");
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(page.getByRole("slider", { name: "Last layer" })).toHaveValue("2");
  await expect(page.getByRole("slider", { name: "Last layer" })).toHaveAttribute(
    "aria-valuetext",
    "Layer 2 of 2, Z 0.45 mm",
  );
  const details = page.getByRole("region", { name: "Plate estimates" });
  const material = details.getByRole("list", { name: "Filament use" });
  await expect(details.getByText("1 h 24 min")).toBeVisible();
  await expect(details.getByText("42 g", { exact: true })).toHaveCount(2);
  await expect(material.getByText("3 g", { exact: true })).toBeVisible();
  await expect(material.getByText("Unknown", { exact: true })).toBeVisible();
  await expect(details.getByText("Thin detail was skipped.")).toBeVisible();
  await expect(link).toHaveAttribute("download", "Plate-1.gcode");
  await page.getByRole("button", { name: "Back to plate" }).click();
  await expect(page.getByRole("region", { name: "Plates and parts" })).toBeVisible();
});

for (const width of [1360, 1024]) {
  test(`plate totals update in the open preview at ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 800 });
    const now = Date.now();
    await page.clock.install({ time: now });
    const release = Promise.withResolvers<void>();
    let requests = 0;
    await offerStock(page);
    await page.route(`**${paths}`, async (route) => {
      const { id, plate } = await submitted(route, "three_mf");
      const first = ++requests === 1;
      if (!first) await release.promise;
      const result = {
        size: Buffer.byteLength(stockU1),
        checksum: checksum(Buffer.from(stockU1)),
        summary: {
          format: "gcode",
          estimates: {
            print_seconds: first ? 3_600 : 0,
            filaments: [{ total_milligrams: first ? 42_000 : null, support_milligrams: null, purge_milligrams: 0 }],
          },
          messages: [],
        },
      };
      await page.route(`**${paths}/${id}/${plate}/download`, (download) => download.fulfill({ body: stockU1 }));
      const reply = job(id, plate, { sliced: result });
      await route.fulfill({ json: first ? reply : { ...reply, expires: new Date(now + 60_000).toISOString() } });
    });
    await openTwoPlates(page);
    const slice = page.getByRole("button", { name: "Slice", exact: true });
    const confirm = page.getByRole("button", { name: "Slice on your Prism3D server" });
    await slice.click();
    await confirm.click();
    await expect(page.getByText("1 of 2 plates sliced")).toBeVisible();
    await page.getByRole("button", { name: "Plate 02", exact: true }).click();
    await slice.click();
    await confirm.click();
    try {
      await page.getByRole("button", { name: "Plate 01", exact: true }).click();
      await page.getByRole("button", { name: "Preview", exact: true }).click();
      const view = page.locator("viewport-view");
      const canvas = view.locator("canvas");
      await expect(canvas).toBeVisible();
      const outer = page.getByRole("checkbox", { name: "Outer wall" });
      await outer.uncheck();
      const last = page.getByRole("slider", { name: "Last layer" });
      await last.press("Home");
      const camera = await view.evaluate((el: ViewportView) => el.camera);
      if (width === 1024) await page.getByRole("button", { name: "Plates", exact: true }).press("Enter");
      const totals = page.getByRole("region", { name: "All sliced plates" });
      await expect(totals.getByText("1 of 2 plates sliced")).toBeVisible();
      release.resolve();
      await expect(totals.getByText("2 of 2 plates sliced")).toBeVisible();
      await expect(totals.getByText("1 h", { exact: true })).toBeVisible();
      await expect(totals.getByText("0 g", { exact: true })).toBeVisible();
      await expect(totals.getByText("Unknown", { exact: true })).toHaveCount(2);
      await info.attach("All sliced plates", { body: await page.screenshot(), contentType: "image/png" });
      await page.clock.fastForward(61_000);
      await expect(totals.getByText("1 of 2 plates sliced")).toBeVisible();
      await expect(totals.getByText("42 g", { exact: true })).toBeVisible();
      await expect(totals.getByText("Plate 02", { exact: true })).toHaveCount(0);
      await expect(last).toHaveValue("1");
      if (width === 1024) await page.getByRole("button", { name: "Results", exact: true }).press("Enter");
      await expect(outer).not.toBeChecked();
      expect(await view.evaluate((el: ViewportView) => el.camera)).toEqual(camera);
    } finally {
      release.resolve();
    }
  });
}

test("Lay flat retires only the edited plate's slice and never uploads the original for it", async ({ page }) => {
  let requests = 0;
  await offerStock(page);
  await page.route(`**${paths}`, async (route) => {
    requests++;
    const { id, plate } = await submitted(route, "three_mf");
    const result = {
      size: Buffer.byteLength(stockU1),
      checksum: checksum(Buffer.from(stockU1)),
      summary: {
        format: "gcode",
        estimates: { print_seconds: 3600, filaments: [] },
        messages: [],
      },
    };
    await route.fulfill({ json: job(id, plate, { sliced: result }) });
  });
  await openTwoPlates(page);
  const slice = page.getByRole("button", { name: "Slice", exact: true });
  const submit = page.getByRole("button", { name: "Slice on your Prism3D server" });
  const first = page.getByRole("button", { name: "Plate 01", exact: true });
  const second = page.getByRole("button", { name: "Plate 02", exact: true });
  const totals = page.getByRole("region", { name: "All sliced plates" });
  await slice.click();
  await submit.click();
  await expect(totals.getByText("1 of 2 plates sliced")).toBeVisible();
  await second.click();
  await slice.click();
  await submit.click();
  await expect(totals.getByText("2 of 2 plates sliced")).toBeVisible();
  const download = page.getByRole("link", { name: "Download", exact: true });
  await page.getByRole("button", { name: "Download", exact: true }).click();
  const files = page.getByRole("dialog", { name: "Download sliced files" });
  const originalSecondResult = await files.getByRole("link", { name: /^Download Plate 02/ }).getAttribute("href");
  expect(originalSecondResult).toBeTruthy();
  await files.getByRole("button", { name: "Cancel", exact: true }).click();
  await first.click();
  const view = page.locator("viewport-view");
  const canvas = view.locator("canvas");
  await page.getByRole("group", { name: "Part placement" }).getByRole("button", { name: "Lay on Face" }).click();
  await canvas.press("1");
  const point = await view.evaluate((el: ViewportView) => {
    const projected = el.sight?.place([13, 13, 4]);
    if (!projected) throw new Error("No projection of the tetrahedron roof");
    return { x: projected[0], y: projected[1] };
  });
  await canvas.click({ position: point });
  await page.getByRole("region", { name: "Lay on Face" }).getByRole("button", { name: "Lay on face" }).click();
  await expect(totals.getByText("1 of 2 plates sliced")).toBeVisible();
  await expect(page.getByRole("button", { name: "Preview", exact: true })).toHaveCount(0);
  await expect(slice).toHaveCount(0);
  await expect(download).toHaveCount(0);
  await second.click();
  await expect(download).toHaveAttribute("href", originalSecondResult ?? "");
  expect(requests).toBe(2);
});

test("a model can still be inspected when the server has no qualified profiles", async ({ page }) => {
  await page.route("**/api/slicer/profiles", (route) => route.fulfill({ json: [] }));
  await open(page);
  await expect(page.getByRole("button", { name: "Slice", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Measure", exact: true })).toBeVisible();
});

test("a catalog that finishes verifying after the editor opens becomes available without a reload", async ({
  page,
}) => {
  const initial = Promise.withResolvers<void>();
  let ready = false;
  await page.route("**/api/slicer/profiles", async (route) => {
    if (ready) return route.fulfill({ json: [offer] });
    await route.fulfill({ status: 503, json: { state: "unavailable", reason: "starting" } });
    initial.resolve();
  });
  await open(page);
  await initial.promise;
  const slice = page.getByRole("button", { name: "Slice", exact: true });
  await expect(slice).toHaveCount(0);
  ready = true;
  await expect(slice).toBeEnabled({ timeout: 20_000 });
});

test("a device slice retries the same source and project after an uncertain save", async ({ page }) => {
  const project = "a9599df2-ecd3-4e05-8245-0625f234be5b";
  const source = "b24365c1-2f4b-4fd8-b6f9-cb42bc52bb65";
  const revision = "6c6a2cfb-2e14-4fc6-8fe5-b999978a0ad6";
  const attempts: unknown[] = [];
  await offerStock(page);
  await page.route(`**${paths}`, async (route) => {
    const { id, plate } = await submitted(route);
    await page.route("**/api/slicer/results/save-device", async (save) => {
      const request = save.request();
      const bytes = request.postDataBuffer();
      const contentType = request.headers()["content-type"];
      if (!bytes || !contentType) throw new Error("Missing paired save body");
      const form = await new Response(new Uint8Array(bytes), { headers: { "content-type": contentType } }).formData();
      const original = form.get("source");
      expect([...form.keys()]).toEqual(["plan", "source"]);
      if (!(original instanceof File)) throw new Error("Missing original source");
      expect(original.name).toBe("Wedge.stl");
      expect(Buffer.from(await original.arrayBuffer())).toEqual(tetrahedron());
      const plan = JSON.parse(String(form.get("plan")));
      expect(plan).toMatchObject({
        destination: { type: "new", title: "To verify" },
        items: [{ job: id, plate, number: 1, name: "Wedge · Plate 01" }],
      });
      attempts.push(plan);
      if (attempts.length === 1) await save.abort("connectionreset");
      else
        await save.fulfill({
          json: {
            project_id: project,
            source_revision_id: source,
            revisions: [{ job: id, plate, revision_id: revision }],
          },
        });
    });
    await route.fulfill({
      json: job(id, plate, {
        sliced: {
          size: Buffer.byteLength(stockU1),
          checksum: checksum(Buffer.from(stockU1)),
          summary: { format: "gcode", messages: [] },
        },
      }),
    });
  });
  await open(page, { withProjects: true });
  await page.getByRole("button", { name: "Slice", exact: true }).click();
  await page.getByRole("button", { name: "Slice on your Prism3D server" }).click();
  const openSave = page.getByRole("button", { name: "Save to Library…", exact: true });
  await openSave.click();
  const dialog = page.getByRole("dialog", { name: "Save to Library" });
  await dialog.getByRole("button", { name: /^New project/ }).click();
  await dialog.getByRole("textbox", { name: "Project name" }).fill("To verify");
  await dialog.getByRole("button", { name: "Review save" }).click();
  expect(attempts).toEqual([]);
  await dialog.getByRole("button", { name: "Save to Library", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveAttribute("data-error", "lost_reply");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(openSave).toBeFocused();
  await openSave.click();
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByRole("link", { name: "Open in Library" })).toHaveAttribute(
    "href",
    `/workspace/library/projects/${project}#revision-${revision}`,
  );
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toEqual(attempts[1]);
});
