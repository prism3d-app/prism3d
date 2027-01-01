import { expect, type Page, test } from "@playwright/test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import type { installEngines } from "./fixtures/slicer-engines";
import { parts } from "./projects-owner-files";
import { enable, openSlicer, withBrowserEngines } from "./slicer-browser-engines";

type Activity = Awaited<ReturnType<typeof installEngines>>;
type Engine = "one" | "two";
const project = "Independent echo profiles";
const file = "Wedge.3mf";
const settings = "Metadata/project_settings.config";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const pinned = (page: Page, id: Engine) => button(page, `Engine: Echo ${id} 1 · 1`);
const slice = (page: Page) => button(page, "Slice on this device");
const recheck = (page: Page) => button(page, "Recheck saved profile");
const result = (page: Page) => page.getByRole("status").and(page.locator("[data-result]"));

// One triangle is the signed echo channel's complete 36-byte mesh budget.
function foreignFile() {
  return Buffer.from(
    zipSync({
      "[Content_Types].xml": parts["[Content_Types].xml"],
      "_rels/.rels": parts["_rels/.rels"],
      "3D/3dmodel.model": strToU8(`<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
        <metadata name="Application">EchoTwo 1.0</metadata>
        <resources><object id="1" name="Wedge" type="model"><mesh><vertices>
        <vertex x="1" y="2" z="3"/><vertex x="4" y="2" z="3"/><vertex x="1" y="8" z="3"/>
        </vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources>
        <build><item objectid="1"/></build></model>`),
      [settings]: strToU8(JSON.stringify({ wall_loops: 3 })),
    }),
  );
}

async function openDevice(page: Page, buffer: Buffer) {
  const chooser = page.waitForEvent("filechooser");
  await button(page, "From this device").click();
  await (await chooser).setFiles({ name: file, mimeType: "model/3mf", buffer });
}

async function expectProfile(page: Page, id: Engine) {
  await expect(pinned(page, id)).toBeEnabled();
  await expect(button(page, "Machine: machine")).toBeEnabled();
  await expect(button(page, "Global process profile: process")).toBeEnabled();
  await expect(button(page, "Filament 1: PLA")).toBeEnabled();
}

async function editWalls(page: Page, before: number, after: number) {
  const field = button(page, "Wall loops");
  await field.click();
  const dialog = page.getByRole("dialog", { name: "Wall loops" });
  const count = dialog.getByRole("spinbutton");
  await expect(count).toHaveValue(String(before));
  await count.fill(String(after));
  await dialog.getByRole("button", { name: "Apply" }).click();
  await expect(field).toHaveText(String(after));
}

async function switchEngine(page: Page, from: Engine, to: Engine, walls: number) {
  await pinned(page, from).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: `Echo ${to}` }).click();
  await dialog.getByRole("button", { name: "Use printer profile" }).click();
  await expectProfile(page, to);
  await expect(button(page, "Wall loops")).toHaveText(String(walls));
}

async function runEcho(page: Page, activity: Activity, id: Engine, walls: number) {
  await slice(page).click();
  await expect(result(page)).toHaveAttribute("data-result", "complete");
  expect(await activity.takeRequests()).toMatchObject([
    { recipe: { selection: { distribution: { id } } }, settings: { process: { walls } } },
  ]);
  expect(activity.reads.splice(0).filter((read) => read.startsWith("package:"))).toEqual([`package:${id}`]);
}

async function selectProfiles(page: Page, activity: Activity) {
  await openSlicer(page);
  await openDevice(page, foreignFile());
  const review = page.getByRole("dialog", { name: `Settings from ${file}` });
  await expect(review.getByText("EchoTwo 1.0", { exact: true })).toBeVisible();
  await expect(review.getByRole("button", { name: "Review Echo two" })).toBeEnabled();
  expect(activity.reads).toEqual([]);
  await review.getByRole("button", { name: "Keep Echo one" }).click();
  await expectProfile(page, "one");
  await button(page, "Review print settings").click();
  await editWalls(page, 3, 4);
  await runEcho(page, activity, "one", 4);
  await switchEngine(page, "one", "two", 4);
  await expect(result(page)).toHaveAttribute("data-result", "stale");
  await editWalls(page, 4, 1);
  await runEcho(page, activity, "two", 1);
  await switchEngine(page, "two", "one", 4);
  await expect(result(page)).toHaveAttribute("data-result", "stale");
}

async function save(page: Page) {
  await button(page, "Save 3MF…").click();
  const dialog = page.getByRole("dialog", { name: "Save to Library" });
  await dialog.getByRole("button", { name: "New project" }).click();
  await dialog.getByLabel("Project name").fill(project);
  await dialog.getByRole("button", { name: "Review save" }).click();
  // The default fixture rejects all uploads. Allow only this confirmed save and its edit lease.
  await page.route("**/api/projects/library/grouped", (route) => route.continue(), { times: 1 });
  await page.route("**/api/projects/library/*/files/*/lock/*", (route) => route.continue());
  await dialog.getByRole("button", { name: "Save to project" }).click();
  await expect(button(page, "Save revision")).toBeDisabled();
  await expect(pinned(page, "one")).toBeEnabled();
  // Close the editor before reloading so the next visit can acquire the real Projects lease.
  const released = page.waitForResponse(
    (response) => response.request().method() === "DELETE" && new URL(response.url()).pathname.includes("/lock/"),
  );
  await button(page, "Open…").click();
  expect((await released).status()).toBe(204);
}

async function reopen(page: Page, activity: Activity) {
  activity.preferOnNextLoad("two");
  await page.goto("/workspace/slicer");
  await button(page, "From Library").click();
  await button(page, project).click();
  const reading = page.waitForResponse("**/api/projects/library/*/revisions/*/original");
  await page.getByRole("button", { name: `${file} Revision 1` }).click();
  const original = await reading;
  expect(original.status()).toBe(200);
  const bytes = await original.body();
  const zip = unzipSync(bytes);
  const source = zip[settings];
  const editable = zip["Metadata/prism3d-slicer.json"];
  if (!source || !editable) throw new Error("Missing original settings or editable document");
  expect(JSON.parse(strFromU8(source))).toEqual({ wall_loops: 3 });
  expect(JSON.parse(strFromU8(editable))).toMatchObject({
    plates: [{ plan: { selection: { distributionId: "one", slots: 1 } } }],
  });
  await expectProfile(page, "one");
  await expect(recheck(page)).toBeEnabled();
  await expect(slice(page)).toBeDisabled();
  return bytes;
}

async function blocked(page: Page, activity: Activity, bytes: Buffer, restriction: "allowed" | "approved") {
  await page.goto("/workspace/slicer");
  await activity.configure(restriction, false);
  await openDevice(page, bytes);
  await expect(pinned(page, "one")).toBeEnabled();
  await expect(page.locator("[data-profile-error]")).toHaveAttribute(
    "data-profile-error",
    restriction === "allowed" ? "policy" : "approval",
  );
  await expect(slice(page)).toBeDisabled();
  await expect(button(page, "Machine: machine")).toBeDisabled();
  expect(activity.reads).toEqual([]);
}

async function offline(page: Page, activity: Activity, bytes: Buffer) {
  await page.goto("/workspace/slicer");
  const profile = "**/fixture/one.json";
  await page.route(profile, (route) => route.abort("internetdisconnected"));
  await openDevice(page, bytes);
  await expectProfile(page, "one");
  await expect(slice(page)).toBeDisabled();
  const failure = page.getByRole("dialog", { name: "Profile not changed" });
  await recheck(page).click();
  await expect(failure.getByRole("alert")).toHaveAttribute("data-error", "unavailable");
  await failure.getByRole("button", { name: "Cancel" }).click();
  await expect(slice(page)).toBeDisabled();
  await expect(pinned(page, "one")).toBeEnabled();
  await recheck(page).click();
  await expect(failure.getByRole("alert")).toHaveAttribute("data-error", "unavailable");
  expect(activity.reads).toEqual([]);
  await page.unroute(profile);
  await failure.getByRole("button", { name: "Retry" }).click();
  await expect(slice(page)).toBeEnabled();
  await expectProfile(page, "one");
  await button(page, "Review print settings").click();
  await expect(button(page, "Wall loops")).toHaveText("4");
  await runEcho(page, activity, "one", 4);
  await switchEngine(page, "one", "two", 1);
  await switchEngine(page, "two", "one", 4);
}

async function disabled(page: Page, activity: Activity, bytes: Buffer) {
  await page.goto("/settings?category=slicer");
  await enable(page, "one", false);
  await openSlicer(page);
  await openDevice(page, bytes);
  await expect(page.locator('[data-profile-error="disabled"]')).toBeVisible();
  await expect(pinned(page, "one")).toBeEnabled();
  await expect(slice(page)).toBeDisabled();
  await button(page, "Plates & parts").click();
  await button(page, "Add plate").click();
  await expect(button(page, "Plate 02")).toHaveAttribute("aria-pressed", "true");
  await button(page, "Setup").click();
  await expect(button(page, "Use preferred · Echo two")).toBeEnabled();
  await button(page, "Undo").click();
  await expect(pinned(page, "one")).toBeEnabled();
  expect(activity.reads).toEqual([]);
  await page.getByRole("link", { name: "Settings → Slicer" }).click();
  await enable(page, "one", true);
  await openSlicer(page);
  await expect(slice(page)).toBeDisabled();
  await recheck(page).click();
  await expect(slice(page)).toBeEnabled();
  await button(page, "Review print settings").click();
  await expect(button(page, "Wall loops")).toHaveText("4");
}

/** Exercise the installed Slicer, Settings and Projects publications in one authenticated shell. */
export async function checkPinnedRecovery(page: Page) {
  await withBrowserEngines(page, async (activity) => {
    await test.step("keep the preferred engine despite the generator hint and switch A → B → A", () =>
      selectProfiles(page, activity));
    await test.step("save both independent edits to a new Library project", () => save(page));
    activity.reads.splice(0);
    const bytes = await test.step("reopen the saved pin instead of the new preferred engine", () =>
      reopen(page, activity));
    expect(activity.reads).toEqual([]);
    await test.step("deny access to the saved engine", () => blocked(page, activity, bytes, "allowed"));
    await test.step("withdraw approval for the saved build", () => blocked(page, activity, bytes, "approved"));
    await test.step("cancel offline recovery, then explicitly retry when restored", () =>
      offline(page, activity, bytes));
    activity.reads.splice(0);
    await test.step("edit while disabled and recover through Settings", () => disabled(page, activity, bytes));
  });
}
