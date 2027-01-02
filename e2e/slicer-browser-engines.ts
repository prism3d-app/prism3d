import { expect, type Page, test } from "@playwright/test";
import { isList, isText, readShape } from "../shared/web/src/cad/shape";
import { installEngines, preference } from "./fixtures/slicer-engines";
import { expectEmptySlicer } from "./projects-release-storage";
import { samePage } from "./same-page";
import { workspaceLink } from "./shell-navigation";

const triangle = `solid part
facet normal 0 0 1
outer loop
vertex 1 2 3
vertex 4 2 3
vertex 1 8 3
endloop
endfacet
endsolid part`;
const settings = "/settings?category=slicer";
const engine = (page: Page, name: string) => page.getByRole("switch", { name: `Echo ${name}` });
const action = (page: Page) => page.getByRole("button", { name: "Slice on this device" });
const preferred = (page: Page) => page.getByRole("button", { name: "Use preferred · Echo one" });
const confirm = (page: Page) => page.getByRole("dialog").getByRole("button", { name: "Use printer profile" });
const selected = (page: Page, id: string) => page.getByRole("button", { name: `Engine: Echo ${id}` });
type Activity = Awaited<ReturnType<typeof installEngines>>;

async function read(page: Page) {
  const response = await page.request.get(preference);
  expect(response.status()).toBe(200);
  const result = readShape(await response.json(), {
    profile_scope: isText,
    revision: isText,
    enabled: (value): value is readonly string[] => isList(value) && value.every(isText),
  });
  if (!result.ok) throw new Error(`Invalid browser engine preference: ${result.field}`);
  return result.value;
}

async function replace(page: Page, current: Awaited<ReturnType<typeof read>>, enabled: readonly string[]) {
  const saved = await page.request.put(preference, { data: { ...current, enabled } });
  expect(saved.status()).toBe(200);
  expect(await saved.json()).toMatchObject({ profile_scope: current.profile_scope, enabled });
}

export async function enable(page: Page, id: string, enabled: boolean) {
  const toggle = engine(page, id);
  await expect(toggle).toBeChecked({ checked: !enabled });
  await toggle.click();
  await expect(toggle).toBeChecked({ checked: enabled });
}

export async function openSlicer(page: Page) {
  const nav = page.getByRole("navigation", { name: "Main" });
  await (await workspaceLink(nav, "Slicer")).click();
  await expect(page).toHaveURL("/workspace/slicer");
}

async function list(page: Page, activity: Activity) {
  await openSlicer(page);
  await page.getByLabel("Device file").setInputFiles({
    name: "Triangle.stl",
    mimeType: "model/stl",
    buffer: Buffer.from(triangle),
  });
  await page.getByRole("button", { name: "Engine: Choose browser engine" }).click();
  const picker = page.getByRole("dialog", { name: "Choose a browser engine" });
  for (const id of ["one", "two"]) await expect(picker.getByRole("button", { name: `Echo ${id}` })).toBeVisible();
  await picker.getByRole("button", { name: "Cancel" }).click();
  await preferred(page).click();
  await expect(confirm(page)).toBeEnabled();
  expect(activity.workers.splice(0)).toEqual([expect.stringContaining("model.worker")]);
  expect(activity.reads).toEqual([]);
}

async function withdraw(page: Page, activity: Activity) {
  await activity.configure("allowed", false);
  await confirm(page).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toHaveAttribute("data-error", "policy");
  await activity.configure("allowed", true);
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await preferred(page).click();
  await expect(confirm(page)).toBeEnabled();
  expect(activity.reads).toEqual([]);
  expect(activity.workers).toEqual([]);
}

async function slice(page: Page, activity: Activity, id: string) {
  const success = page.getByRole("status").getByText("Sliced on this device", { exact: true });
  await confirm(page).click();
  await expect(selected(page, id)).toBeVisible();
  await expect(action(page)).toBeEnabled();
  await expect(success).toHaveCount(0);
  expect(activity.reads.splice(0)).toEqual([`/fixture/${id}.json`]);
  expect(activity.workers).toEqual([]);
  await action(page).click();
  await expect(success).toBeVisible();
  expectOnlySelected(activity, id);
}

function expectOnlySelected(activity: Activity, id: string) {
  expect(activity.workers.splice(0)).toEqual([expect.stringContaining("slice.worker")]);
  const reads = activity.reads.splice(0);
  expect(reads.filter((read) => !read.endsWith(".js"))).toEqual([
    `/fixture/${id}.json`,
    `/fixture/${id}.json`,
    `package:${id}`,
  ]);
}

async function loseCache(page: Page, activity: Activity) {
  await activity.configure("cached", true);
  expect(await page.evaluate(() => caches.delete("prism3d.extensions.v1"))).toBe(true);
  await action(page).click();
  await expect(page.getByRole("status").locator('[data-error="engine"]')).toContainText("offline");
  const retry = page.getByRole("button", { name: "Retry on this device" });
  await expect(retry).toBeEnabled();
  await expect(selected(page, "two")).toBeVisible();
  expect(activity.reads.splice(0)).toEqual(["/fixture/two.json", "/fixture/two.json"]);
  expect(activity.workers).toEqual([]);
  await activity.configure("cached", false);
  await retry.press("Enter");
  await expect(page.getByRole("status").getByText("Sliced on this device")).toBeVisible();
  expectOnlySelected(activity, "two");
}

async function revisit(page: Page, activity: Activity) {
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("navigation", { name: "Settings categories" }).getByRole("link", { name: "Slicer" }).click();
  await enable(page, "one", false);
  await openSlicer(page);
  await expect(selected(page, "one")).toBeVisible();
  await expect(action(page)).toBeDisabled();
  const link = page.getByRole("link", { name: "Settings → Slicer" });
  await expect(link).toHaveAttribute("href", settings);
  await link.click();
  await enable(page, "one", true);
  await openSlicer(page);
  await expect(selected(page, "one")).toBeVisible();
  await expect(action(page)).toBeEnabled();
  await selected(page, "one").click();
  await page.getByRole("dialog").getByRole("button", { name: "Echo two" }).click();
  await expect(confirm(page)).toBeEnabled();
  expect(activity.reads).toEqual([]);
  expect(activity.workers).toEqual([]);
}

export async function withBrowserEngines(page: Page, run: (activity: Activity) => Promise<void>) {
  await expectEmptySlicer(page);
  const original = await read(page);
  const others = original.enabled.filter((id) => id !== "one" && id !== "two");
  const activity = await installEngines(page);
  try {
    if (others.length !== original.enabled.length) await replace(page, original, others);
    await page.goto(settings);
    await expect(engine(page, "one")).toHaveAccessibleDescription("fixture · 0.4 mm");
    expect(activity.reads).toEqual([]);
    expect(activity.workers).toEqual([]);
    await enable(page, "one", true);
    await enable(page, "two", true);
    await page.reload();
    await expect(engine(page, "one")).toBeChecked();
    await expect(engine(page, "two")).toBeChecked();
    expect((await read(page)).enabled).toEqual([...others, "one", "two"].sort());
    expect(activity.reads).toEqual([]);
    expect(activity.workers).toEqual([]);
    await run(activity);
  } finally {
    const current = await read(page);
    expect(current.profile_scope).toBe(original.profile_scope);
    if (current.revision !== original.revision) await replace(page, current, original.enabled);
  }
}

/** Installed Settings, real personal storage and the mounted plate share one Host session. */
export async function checkBrowserEngines(page: Page) {
  await withBrowserEngines(page, async (activity) => {
    const same = samePage(page);
    await test.step("list both enabled engines without loading either", () => list(page, activity));
    await test.step("withdraw policy between listing and profile confirmation", () => withdraw(page, activity));
    await test.step("slice with the preferred engine", () => slice(page, activity, "one"));
    await test.step("keep the pin through disable and re-enable, then choose another engine", () =>
      revisit(page, activity));
    await test.step("slice with the alternate engine", () => slice(page, activity, "two"));
    await test.step("loss of cached bytes requires an explicit retry", () => loseCache(page, activity));
    same();
  });
}
