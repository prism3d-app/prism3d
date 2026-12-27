import { expect, type Page, test } from "@playwright/test";
import { openSettings, retentionOptions } from "./fixture";

const device = {
  source: "fe58f2fe-1e0f-4951-b4a3-129f56169206",
  generation: "ff0159f2-b6b2-49c1-b594-14f95ee8d660",
  device: "c7e48501-737a-40c3-ac43-3a66b1b92220",
};
const other = { ...device, generation: "042c105d-6ee0-4468-b38a-a4f5f70703cf" };
const series = { device, capability: "temperature", channel: "7991e80a-d660-4ec7-a692-763d48e00218" };
const binding = {
  resource: { machine: "9c3b8e5c-91d5-48e4-b7bc-9853207189e7" },
  revision: "6dc668a1-c7be-4741-8bcd-2d34ee39307c",
  from: "2026-01-01T00:00:00Z",
  until: null,
};
const cell = { phase: "print", purpose: "history", sampling: "on_change" };
const profile = { id: "811a1a25-0cbc-46f8-a1b8-25f035ce551a", name: "Standard", schedule: [cell] };
const edit = {
  revision: "first",
  profiles: [profile],
  assignments: [],
  workshop: [],
  devices: [],
  series: [],
  retention: [],
};
const before = { origin: "workshop", sampling: "off" };
const after = { origin: { profile: profile.id }, sampling: cell.sampling };
const change = { phase: "print", purpose: "history", before, after, rules: [] };
const preview = {
  revision: edit.revision,
  impacts: [{ series, bindings: [binding], changes: [change] }],
  preserved: [],
};

async function start(page: Page, conflict = false) {
  const saves: unknown[] = [];
  const previews: unknown[] = [];
  await page.route("**/api/settings/capture", async (route) => {
    const request = route.request();
    if (request.method() === "GET") {
      const channels = [device, other].map((identity) => ({
        series: { ...series, device: identity },
        bindings: [binding],
        rules: [],
        phase: "idle",
        effective: [{ ...cell, ...before }],
      }));
      return route.fulfill({
        json: {
          edit: conflict ? edit : (saves[0] ?? edit),
          retention_options: retentionOptions,
          channels,
          phases: ["print", "idle"],
          purposes: ["history"],
          presets: [],
        },
      });
    }
    expect(request.method()).toBe("PUT");
    saves.push(request.postDataJSON());
    return conflict
      ? route.fulfill({ status: 409, json: { code: "capture_changed" } })
      : route.fulfill({ json: { revision: "second" } });
  });
  await page.route("**/api/settings/capture/preview", async (route) => {
    expect(route.request().method()).toBe("POST");
    previews.push(route.request().postDataJSON());
    return route.fulfill({ json: preview });
  });
  const unexpected = await openSettings(page, "admin", "capture");
  await page.getByRole("link", { name: "Capture" }).press("Enter");
  return { saves, previews, unexpected };
}

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

async function fits(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

for (const width of [1280, 390]) {
  test(`Assign by generation with the keyboard at ${width}px and return focus after review and save`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const { saves, previews, unexpected } = await start(page);
    const launch = button(page, "Assign Standard");
    await launch.press("Enter");
    await button(page, "Select all").focus();
    await page.keyboard.press("Tab");
    const check = page.getByRole("checkbox", {
      name: `Device ${device.device} · Source ${device.source} · Generation ${device.generation}`,
    });
    await expect(check).toBeFocused();
    await expect(check).not.toBeChecked();
    await expect(button(page, "Review 0 devices")).toBeDisabled();
    await fits(page);
    await page.keyboard.press("Space");
    await expect(check).toBeChecked();
    await expect(page.getByRole("status")).toHaveAttribute("data-selected", "1");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    const review = button(page, "Review 1 device");
    await expect(review).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Review 1 device" })).toBeFocused();
    await expect(page.getByRole("group", { name: "Changed readings" })).toBeVisible();
    await fits(page);
    await page.keyboard.press("Escape");
    await expect(review).toBeFocused();
    await expect(check).toBeChecked();
    await page.keyboard.press("Escape");
    await expect(launch).toBeFocused();
    expect(saves).toEqual([]);
    await launch.press("Enter");
    await expect(check).not.toBeChecked();
    await check.press("Space");
    await review.press("Enter");
    const proposed = { ...edit, assignments: [{ device, profile: profile.id }] };
    await button(page, "Apply together").press("Enter");
    await expect(page.getByRole("status")).toHaveAttribute("data-updated", "1");
    await expect(page.getByRole("heading", { name: "Standard assigned" })).toBeFocused();
    await fits(page);
    await button(page, "Done").press("Enter");
    await expect(launch).toBeFocused();
    await expect(button(page, "Unassign Standard")).toBeVisible();
    expect(saves).toEqual([proposed]);
    expect(previews).toEqual([proposed, proposed]);
    expect(unexpected).toEqual([]);
  });
}

test("a changed binding on save clears the phone selection and never replays it", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { previews, saves, unexpected } = await start(page, true);
  await button(page, "Assign Standard").click();
  await button(page, "Select all").click();
  await button(page, "Review 2 devices").click();
  await button(page, "Apply together").click();
  const alert = page.getByRole("alert");
  await expect(alert).toHaveAttribute("data-code", "conflict");
  await expect(alert).toBeFocused();
  await expect(button(page, "Apply together")).toHaveCount(0);
  await button(page, "Reload").click();
  await button(page, "Assign Standard").click();
  await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await expect(button(page, "Review 0 devices")).toBeDisabled();
  expect(saves).toEqual([
    {
      ...edit,
      assignments: [
        { device, profile: profile.id },
        { device: other, profile: profile.id },
      ],
    },
  ]);
  expect(previews).toEqual(saves);
  expect(unexpected).toEqual([]);
});
