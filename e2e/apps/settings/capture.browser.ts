import { expect, type Page, test } from "@playwright/test";
import { openSettings, retentionOptions } from "./fixture";

const edit = { revision: "start", workshop: [], profiles: [], assignments: [], devices: [], series: [], retention: [] };
const capture = {
  edit,
  retention_options: retentionOptions,
  phases: ["idle", "preparation", "print", "pause", "fault", "cooldown"],
  purposes: ["history", "pre_event", "archive", "detector"],
  presets: [
    { name: "monitoring_only", schedule: [{ phase: "print", purpose: "history", sampling: "off" }] },
    { name: "diagnostics", schedule: [{ phase: "print", purpose: "history", sampling: "full" }] },
    { name: "full_archival", schedule: [{ phase: "print", purpose: "archive", sampling: "full" }] },
  ],
  channels: [],
};

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

async function open(page: Page) {
  const unexpected = await openSettings(page, "admin", "capture");
  const link = page.getByRole("link", { name: "Capture" });
  await link.press("Enter");
  await expect(link).toHaveAttribute("aria-current", "page");
  return unexpected;
}

async function fits(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

test("a Member cannot open or probe Capture, even with installation support and a bookmark", async ({ page }) => {
  const unexpected = await openSettings(page, "member", "capture");
  await page.goto("/settings?capture&category=capture");
  await expect(page.getByRole("link", { name: "General" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("link", { name: "Capture" })).toHaveCount(0);
  expect(unexpected).toEqual([]);
});

for (const width of [1280, 390]) {
  test(`Capture at ${width}px: keyboard, validation, retained draft and focus after save`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const previews: unknown[] = [];
    const saves: unknown[] = [];
    await page.route("**/api/settings/capture", async (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: { ...capture, edit: saves[0] ?? edit } });
      expect(route.request().method()).toBe("PUT");
      saves.push(route.request().postDataJSON());
      return route.fulfill({ json: { revision: "saved" } });
    });
    await page.route("**/api/settings/capture/preview", async (route) => {
      expect(route.request().method()).toBe("POST");
      previews.push(route.request().postDataJSON());
      return route.fulfill({ json: { revision: "start", impacts: [], preserved: [] } });
    });
    const unexpected = await open(page);
    const add = button(page, "New profile");
    await expect(add).toBeVisible();
    await fits(page);
    await add.press("Enter");
    const name = page.getByRole("textbox", { name: "Profile name" });
    await expect(name).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(button(page, "Monitoring only")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(name).toHaveAttribute("aria-invalid", "true");
    await expect(name).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(add).toBeFocused();
    await add.press("Enter");
    await name.fill("Lab readings");
    await button(page, "Diagnostics").press("Enter");
    await page.getByRole("link", { name: "General" }).click();
    await expect(name).toBeHidden();
    await page.getByRole("link", { name: "Capture" }).click();
    await expect(name).toHaveValue("Lab readings");
    await button(page, "Printing").press("Enter");
    await button(page, "Graph history").press("Enter");
    await expect(button(page, "Every received reading")).toHaveAttribute("aria-pressed", "true");
    await button(page, "Interval").press("Space");
    const interval = page.getByRole("textbox", { name: "Interval (seconds)" });
    await interval.fill("0");
    await button(page, "Keep change").press("Enter");
    await expect(interval).toBeFocused();
    await expect(interval).toHaveAttribute("aria-invalid", "true");
    await fits(page);
    await interval.fill("12");
    await button(page, "Keep change").press("Enter");
    await expect(button(page, "Graph history")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(button(page, "Printing")).toBeFocused();
    await button(page, "Review changes").press("Enter");
    await expect(button(page, "Apply change")).toBeVisible();
    expect(saves).toEqual([]);
    expect(previews).toMatchObject([
      {
        profiles: [
          {
            name: "Lab readings",
            schedule: [{ phase: "print", purpose: "history", sampling: { interval_seconds: 12 } }],
          },
        ],
      },
    ]);
    await button(page, "Apply change").press("Enter");
    await expect(button(page, "Lab readings")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Capture profiles" })).toBeFocused();
    expect(saves).toEqual(previews);
    expect(unexpected).toEqual([]);
    await fits(page);
  });

  test(`Capture at ${width}px: a stale workshop review is discarded before reloading`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.route("**/api/settings/capture", (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ json: capture })
        : route.fulfill({ status: 409, json: { code: "capture_changed" } }),
    );
    await page.route("**/api/settings/capture/preview", (route) =>
      route.fulfill({ json: { revision: "start", impacts: [], preserved: [] } }),
    );
    const unexpected = await open(page);
    for (const name of [
      "Workshop defaults",
      "Idle",
      "Archive input",
      "On change",
      "Keep change",
      "Back",
      "Review changes",
      "Apply change",
    ]) {
      await button(page, name).click();
    }
    const conflict = page.getByRole("alert");
    await expect(conflict).toHaveAttribute("data-code", "conflict");
    await expect(conflict).toBeFocused();
    await expect(button(page, "Apply change")).toHaveCount(0);
    await button(page, "Reload").click();
    await button(page, "Workshop defaults").click();
    await expect(button(page, "Review changes")).toBeDisabled();
    expect(unexpected).toEqual([]);
  });
}
