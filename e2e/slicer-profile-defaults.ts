import { expect, type Page, test } from "@playwright/test";
import type { OpenModel } from "../apps/slicer/web/src/open/open-model";
import { expectEmptySlicer } from "./projects-release-storage";
import { stockOrcaTwoPlates } from "./slicer-orca-model";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const filament = (page: Page) => page.getByRole("combobox", { name: "Project filament" });
const walls = (page: Page) => page.locator('[data-process-field="walls"] > span');
const reset = (page: Page) => button(page, "Reset Wall loops");
const modelWorker = /\/model\.worker(?:-[\w-]+)?\.js$/;
const workerRuntime = /\/rolldown-runtime-[\w-]+\.js$/;
const viewport = /\/viewport-view\.(?:js|css)$/;

function shellAsset(path: string, type: string) {
  return (
    [modelWorker, workerRuntime, viewport].some((pattern) => pattern.test(path)) ||
    path === "/api/slicer/profiles" ||
    path.startsWith("/api/session/") ||
    ["image", "font"].includes(type)
  );
}

async function openOffline(page: Page) {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await expectEmptySlicer(page);
  await page.goto("/workspace/slicer");
  await expect(button(page, "From this device")).toBeVisible();

  const origin = new URL(page.url()).origin;
  const unexpected: string[] = [];
  const workers: string[] = [];
  page.on("worker", (worker) => workers.push(worker.url()));
  const context = page.context();
  context.on("request", (request) => {
    const url = new URL(request.url());
    // The shell can recheck its session and reload the chooser artwork. Empty server
    // profile discovery is independent of the file. No engine, job or upload is needed.
    if (url.origin === origin && !url.search && request.method() === "GET" && request.postDataBuffer() === null) {
      if (shellAsset(url.pathname, request.resourceType())) return;
    }
    unexpected.push(`${request.method()} ${url.href}`);
  });
  const [worker, runtime] = await Promise.all([
    context.waitForEvent("response", (response) => modelWorker.test(new URL(response.url()).pathname)),
    context.waitForEvent("response", (response) => workerRuntime.test(new URL(response.url()).pathname)),
    page.getByLabel("Device file").setInputFiles(stockOrcaTwoPlates()),
  ]);
  await expect(button(page, "Printer: Choose a printer")).toBeEnabled();
  await context.setOffline(true);
  return { worker, runtime, workers, unexpected };
}

async function chooseA1(page: Page) {
  await button(page, "Printer: Choose a printer").click();
  const printer = page.getByRole("dialog", { name: "Choose a printer" });
  await printer.getByRole("button", { name: "Bambu Lab", exact: true }).click();
  // The row includes dimensions in its accessible name. Match the model exactly, not A1 mini.
  await printer
    .getByRole("button")
    .filter({ has: page.getByText("A1", { exact: true }) })
    .click();
  await expect(button(page, "Printer: A1")).toBeEnabled();
}

async function choosePla(page: Page) {
  await filament(page).selectOption({ label: "Generic PLA" });
  await expect(filament(page)).toHaveValue("pla");
}

export async function checkMissingNozzle(page: Page) {
  const { worker, workers, unexpected } = await openOffline(page);
  await chooseA1(page);
  await choosePla(page);
  await expect(button(page, "Nozzle: Not chosen")).toBeEnabled();
  const explanation = page.locator("[data-no-profile]");
  await expect(explanation).toBeVisible();
  await expect(explanation).not.toBeEmpty();
  await expect(page.locator("[data-process-field]")).toHaveCount(0);
  expect(workers).toEqual([worker.url()]);
  expect(unexpected).toEqual([]);
}

async function selectScope(page: Page, name: string) {
  const scope = button(page, name);
  await scope.click();
  await expect(scope).toHaveAttribute("aria-pressed", "true");
}

async function editWalls(page: Page, before: number, after: number) {
  await expect(walls(page)).toHaveText(String(before));
  await expect(reset(page)).toBeHidden();
  await button(page, "Wall loops").click();
  const dialog = page.getByRole("dialog", { name: "Wall loops" });
  const count = dialog.getByRole("spinbutton", { name: "Wall loops" });
  await expect(count).toHaveValue(String(before));
  await count.fill(String(after));
  await dialog.getByRole("button", { name: "Apply" }).click();
  await expect(dialog).toBeHidden();
  await expect(walls(page)).toHaveText(String(after));
  await expect(reset(page)).toBeEnabled();
}

async function inspectPlate(page: Page, number: 1 | 2, value: number) {
  await page.getByRole("combobox", { name: "Active plate" }).selectOption({ label: `Plate 0${number}` });
  await selectScope(page, `Plate ${number}`);
  await expect(walls(page)).toHaveText(String(value));
}

async function reopenEditable(page: Page) {
  // Save 3MF… in the shell targets Library. Use the installed model's local writer instead.
  const bytes = await page.evaluate(async (runtime) => {
    const { runtimeFor }: typeof import("../shared/web/src/runtime") = await import(runtime);
    const { openWork } = runtimeFor(document);
    const model = openWork.find(
      (session): session is OpenModel => session.address === "/workspace/slicer" && "writeEditable" in session,
    );
    if (!model) throw new Error("Missing Slicer document");
    const saved = await model.writeEditable();
    if (saved.status !== "ready") throw new Error(JSON.stringify(saved));
    openWork.close(model);
    return Array.from(new Uint8Array(await saved.file.arrayBuffer()));
  }, "@prism3d/shared/runtime");
  await expect(button(page, "From this device")).toBeVisible();
  await page.getByLabel("Device file").setInputFiles({
    name: "Edited.3mf",
    mimeType: "model/3mf",
    buffer: Buffer.from(bytes),
  });
  await expect(button(page, "Printer: A1")).toBeEnabled();
  await expect(button(page, "Nozzle: 0.4 mm · A1 DiamondBack HotEnd")).toBeEnabled();
  await expect(filament(page)).toHaveValue("pla");
  await expect(button(page, "Undo")).toBeDisabled();
}

export async function checkProfileDefaults(page: Page) {
  const { worker, runtime, workers, unexpected } = await openOffline(page);
  // Owner sandbox routing disables Chromium's HTTP cache. Reuse only the model reader and
  // its module runtime, byte for byte from this release, when reopening the second file.
  for (const asset of [worker, runtime]) {
    const body = await asset.body();
    await page
      .context()
      .route(asset.url(), (route) => route.fulfill({ body, contentType: "text/javascript" }), { times: 1 });
  }

  await test.step("inherit two walls from the offline A1 setup, then override Global and only plate 1", async () => {
    await chooseA1(page);
    await button(page, "Nozzle: Not chosen").click();
    const nozzle = page.getByRole("dialog", { name: "Nozzle" });
    await nozzle.getByRole("button", { name: "0.4 mm", exact: true }).click();
    await nozzle.getByRole("button", { name: /A1 DiamondBack HotEnd/ }).click();
    await choosePla(page);
    await selectScope(page, "Global");
    await expect(page.locator("[data-no-profile]")).toBeHidden();
    await editWalls(page, 2, 3);
    await selectScope(page, "Plate 1");
    await editWalls(page, 3, 5);
    await inspectPlate(page, 2, 3);
    await expect(reset(page)).toBeHidden();
  });

  await test.step("reopen the editable device bytes with both scopes intact", async () => {
    await reopenEditable(page);
    await inspectPlate(page, 2, 3);
    await expect(reset(page)).toBeHidden();
    await inspectPlate(page, 1, 5);
  });

  await test.step("reset the plate to Global, then Global to the saved profile", async () => {
    await reset(page).click();
    await expect(walls(page)).toHaveText("3");
    await expect(reset(page)).toBeHidden();
    await selectScope(page, "Global");
    await expect(walls(page)).toHaveText("3");
    await reset(page).click();
    await expect(walls(page)).toHaveText("2");
    await expect(reset(page)).toBeHidden();
    await inspectPlate(page, 1, 2);
    await inspectPlate(page, 2, 2);
  });
  expect(workers).toEqual([worker.url(), worker.url()]);
  expect(unexpected).toEqual([]);
}
