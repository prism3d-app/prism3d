import { expect, type Page } from "@playwright/test";
import { test } from "./owner-session";

const path = "/api/projects/storage/admin";

function action(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

async function save(page: Page, name: string, status = 204) {
  const result = page.waitForResponse(
    (response) => new URL(response.url()).pathname === path && response.request().method() === "PUT",
  );
  await action(page, name).click();
  expect((await result).status()).toBe(status);
}

async function editQuota(page: Page, value: string) {
  await action(page, "Edit quota").click();
  await page.getByLabel("Limit in GiB", { exact: true }).fill(value);
}

async function saved(page: Page, quota: string | null, warning: object) {
  const response = await page.request.get(path);
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({
    locations: expect.arrayContaining([
      expect.objectContaining({
        name: "Workshop Library",
        capacity: expect.objectContaining({ admin_quota_bytes: quota, warning }),
      }),
    ]),
  });
}

async function configure(page: Page, edit: object) {
  const catalog = await page.request.get(path);
  expect(catalog.status()).toBe(200);
  const { locations } = await catalog.json();
  const { id, revision } = locations.find(({ kind }: { kind: string }) => kind === "local");
  const response = await page.request.put(path, { data: { ...edit, id, revision } });
  expect(response.status()).toBe(204);
}

async function openLocal(page: Page) {
  await page.goto("/settings?category=storage");
  await action(page, "Workshop Library").press("Enter");
}

const quota = { action: "quota", bytes: "8589934592" };
const percent = { kind: "percent", value: 20 };

test("a hard quota persists in exact bytes", async ({ page }) => {
  await configure(page, { action: "warning", warning: { kind: "off" } });
  await configure(page, { action: "quota", bytes: null });
  await openLocal(page);
  await editQuota(page, "8");
  await save(page, "Save quota");
  await saved(page, quota.bytes, { kind: "off" });
});

test("a stale tab cannot overwrite a newer warning by saving its quota", async ({ page, context }) => {
  await configure(page, quota);
  await configure(page, { action: "warning", warning: { kind: "off" } });
  await openLocal(page);
  const stale = await context.newPage();
  await openLocal(stale);
  await editQuota(stale, "12");

  await action(page, "Edit warning").click();
  await page.getByRole("radio", { name: "Percent" }).check();
  await page.getByLabel("Warn at or below (%)").fill("20");
  await save(page, "Save warning");
  await save(stale, "Save quota", 409);
  await expect(stale.locator('[data-code="conflict"]')).toBeVisible();
  await stale.close();
  await saved(page, quota.bytes, percent);
});

test("switching a percentage warning to GiB preserves the hard quota", async ({ page }) => {
  await configure(page, quota);
  await configure(page, { action: "warning", warning: percent });
  await openLocal(page);
  await action(page, "Edit warning").click();
  await expect(page.getByRole("radio", { name: "Percent" })).toBeChecked();
  await page.getByRole("radio", { name: "GiB" }).check();
  await page.getByLabel("Warn at or below (GiB)").fill("1");
  await save(page, "Save warning");
  await saved(page, quota.bytes, { kind: "bytes", value: "1073741824" });
});

test("a phone fits the warning editor and its preview without horizontal scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openLocal(page);
  await action(page, "Edit warning").click();
  await page.getByRole("radio", { name: "GiB" }).check();
  await page.getByLabel("Warn at or below (GiB)").fill("1");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("turning off a percentage warning allows clearing the last quota", async ({ page }) => {
  await configure(page, quota);
  await configure(page, { action: "warning", warning: percent });
  await openLocal(page);
  await action(page, "Edit warning").click();
  await page.getByRole("radio", { name: "Off" }).check();
  await save(page, "Save warning");
  await editQuota(page, "");
  await save(page, "Save quota");
  await saved(page, null, { kind: "off" });
});

test("a reviewed mount policy and a workshop suggestion leave the Library default alone", async ({ page }) => {
  await page.goto("/settings?category=storage");
  await action(page, "Add destination").press("Enter");
  await action(page, "Approved mount").click();
  await page.getByLabel("Name", { exact: true }).fill("Cold tier");
  await page.getByRole("combobox", { name: "Folder", exact: true }).selectOption({ label: "Tier drive" });
  await save(page, "Check and save");
  await action(page, "New content").click();
  const destination = page.getByRole("combobox", { name: "Destination", exact: true });
  await destination.selectOption({ label: "Cold tier" });
  const archive = await destination.inputValue();
  await save(page, "Make default");
  await action(page, "New policy").click();
  const initial = page.getByRole("combobox", { name: "Initial destination" });
  await expect(initial).toHaveValue(archive);
  await initial.selectOption({ label: "Workshop Library" });
  const library = await initial.inputValue();
  await page.getByLabel("Name", { exact: true }).fill("Quarterly");
  await page.getByRole("radio", { name: "Age", exact: true }).check();
  await page.getByRole("combobox", { name: "Move to" }).selectOption(archive);
  await page.getByLabel("At least this many days old").fill("90");
  await action(page, "Review policy").click();
  const before = await page.request.get(path);
  expect(await before.json()).toMatchObject({
    projects: { default_id: library },
    suggestion: { id: archive },
    policies: expect.not.arrayContaining([expect.objectContaining({ name: "Quarterly" })]),
  });
  await save(page, "Save policy");
  await page.reload();
  await expect(action(page, "Quarterly")).toBeVisible();
  const savedPolicy = await page.request.get(path);
  expect(await savedPolicy.json()).toMatchObject({
    projects: { default_id: library },
    policies: expect.arrayContaining([
      expect.objectContaining({
        name: "Quarterly",
        initial_id: library,
        transition: { destination_id: archive, trigger: "age_seconds", value: "7776000" },
      }),
    ]),
  });
});
