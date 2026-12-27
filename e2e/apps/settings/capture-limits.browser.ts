import { expect, type Page, test } from "@playwright/test";
import { button, fits } from "./capture";
import { openSettings, retentionOptions } from "./fixture";

const profile = "975308d2-f259-44c7-9dd1-b3985b7c5663";
const target = { place: "fc9eaeb7-0402-4178-b5ad-b282867ef010" };
const policy = { id: "approved", revision: "current", approval: "original" };
const channel = {
  source: "0512bade-153b-4fd1-b34d-0b4785ec6d59",
  generation: "fb7b9b5d-63a0-46ff-bf9d-68c26e693ae2",
  device: "3c8dc257-02f2-428f-867c-1dffa7c4a756",
  capability: "power",
  channel: "00533003-26f6-4f73-a73a-c12ed82bdadd",
  revision: "14f29d80-714a-4912-b080-48cf9c370512",
};
const rule = {
  profile,
  target,
  policy,
  channels: [channel],
  outcomes: ["interrupted"],
  max_records: 55,
  retention_days: 7,
};
const edit = {
  revision: "v1",
  workshop: [],
  profiles: [{ id: profile, name: "Standard", schedule: [{ phase: "idle", purpose: "archive", sampling: "full" }] }],
  assignments: [],
  devices: [],
  series: [],
  retention: [],
};
const data = {
  edit,
  phases: ["idle", "preparation", "print"],
  purposes: ["history", "pre_event", "archive", "detector"],
  presets: [],
  retention_options: retentionOptions,
  archive_options: {
    channels: [{ target, channel }],
    policies: [{ name: "Workshop archive", policy }],
    max_records: 55,
    max_channels: 3,
    max_retention_days: 7,
  },
  channels: [],
};

async function open(page: Page, width: number, archive = false) {
  await page.setViewportSize({ width, height: 844 });
  const saves: unknown[] = [];
  const reviews: unknown[] = [];
  await page.route("**/api/settings/capture", async (route) => {
    const request = route.request();
    if (request.method() === "GET") {
      return route.fulfill({ json: { ...data, edit: saves[0] ?? edit } });
    }
    expect(request.method()).toBe("PUT");
    saves.push(request.postDataJSON());
    return route.fulfill({ json: { revision: "v2" } });
  });
  await page.route("**/api/settings/capture/preview", async (route) => {
    expect(route.request().method()).toBe("POST");
    reviews.push(route.request().postDataJSON());
    return route.fulfill({
      json: {
        revision: edit.revision,
        impacts: [],
        preserved: [],
        archives: archive ? { before: [], after: [rule], assigned_before: [], assigned_after: [] } : undefined,
      },
    });
  });
  const unexpected = await openSettings(page, "admin", "capture");
  await page.getByRole("link", { name: "Capture" }).press("Enter");
  await button(page, "Standard").press("Enter");
  return { saves, reviews, unexpected };
}

test("a withdrawn Storage approval cannot be silently replaced on a phone, even for the same policy", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fresh = { ...policy, approval: "renewed" };
  const current = { ...edit, archives: [rule] };
  const proposals: unknown[] = [];
  await page.route("**/api/settings/capture", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const policies = [{ name: "Workshop archive", policy: proposals.length ? fresh : policy }];
    return route.fulfill({ json: { ...data, edit: current, archive_options: { ...data.archive_options, policies } } });
  });
  await page.route("**/api/settings/capture/preview", async (route) => {
    proposals.push(route.request().postDataJSON());
    if (proposals.length === 1) return route.fulfill({ status: 409, json: { code: "archive_policy_unavailable" } });
    return route.fulfill({
      json: {
        revision: edit.revision,
        impacts: [],
        preserved: [],
        archives: { before: [rule], after: [{ ...rule, policy: fresh }], assigned_before: [], assigned_after: [] },
      },
    });
  });
  const unexpected = await openSettings(page, "admin", "capture");
  await page.getByRole("link", { name: "Capture" }).press("Enter");
  const openArchive = async () => {
    await button(page, "Standard").press("Enter");
    await button(page, "Session archives").press("Enter");
  };
  await openArchive();
  const maximum = page.getByLabel("Maximum readings per session");
  await maximum.fill("20");
  const review = button(page, "Review limits");
  await review.press("Enter");
  const alert = page.getByRole("alert");
  await expect(alert).toHaveAttribute("data-code", "policy");
  await expect(alert).toBeFocused();
  await expect(button(page, "Apply change")).toHaveCount(0);
  await button(page, "Reload").press("Enter");
  await openArchive();
  await expect(alert).toHaveAttribute("data-code", "policy");
  await expect(maximum).toHaveValue("55");
  await review.press("Enter");
  await expect(alert).toBeFocused();
  expect(proposals).toHaveLength(1);
  await button(page, "Storage policy").press("Enter");
  await button(page, "Workshop archive").press("Enter");
  await expect(button(page, "Storage policy")).toBeFocused();
  await review.press("Enter");
  await expect(button(page, "Apply change")).toBeVisible();
  await expect(page.getByRole("group", { name: "New archive rule" })).toHaveAttribute("data-records", "55");
  await fits(page);
  expect(proposals).toEqual([
    { ...edit, archives: [{ ...rule, max_records: 20 }] },
    { ...edit, archives: [{ ...rule, policy: fresh }] },
  ]);
  expect(unexpected).toEqual([]);
});

for (const width of [1280, 390]) {
  test(`drying archive at ${width}px: keyboard selection, owner limits and cancel before saving`, async ({ page }) => {
    const { reviews, saves, unexpected } = await open(page, width, true);
    await button(page, "Session archives").press("Enter");
    const title = page.getByRole("heading", { name: "Session archives" });
    await expect(title).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(button(page, "Learn more")).toBeFocused();
    await button(page, "Drying outcomes").press("Enter");
    await expect(page.getByRole("checkbox", { name: "Failed" })).toHaveCount(0);
    await page.getByRole("checkbox", { name: "Interrupted" }).press("Space");
    await button(page, "Keep outcomes").press("Enter");
    await expect(button(page, "Drying outcomes")).toBeFocused();
    await button(page, "Selected readings").press("Enter");
    await page.getByRole("checkbox").press("Space");
    await fits(page);
    await button(page, "Keep readings").press("Enter");
    await button(page, "Storage policy").press("Enter");
    await button(page, "Workshop archive").press("Enter");
    await expect(button(page, "Storage policy")).toBeFocused();
    await page.getByLabel("Keep archives (days)").fill("7");
    const count = page.getByLabel("Maximum readings per session");
    await count.fill("56");
    await button(page, "Review limits").press("Enter");
    await expect(count).toBeFocused();
    await expect(count).toHaveAttribute("aria-invalid", "true");
    expect(reviews).toEqual([]);
    await count.fill("55");
    await button(page, "Review limits").press("Enter");
    const apply = button(page, "Apply change");
    await expect(apply).toBeVisible();
    await fits(page);
    await apply.press("Escape");
    await expect(button(page, "Review limits")).toBeFocused();
    await expect(count).toHaveValue("55");
    expect(saves).toEqual([]);
    await button(page, "Review limits").press("Enter");
    await apply.press("Enter");
    await expect(page.locator('[data-state="saved"]')).toBeVisible();
    const expected = { ...edit, archives: [rule] };
    expect(reviews).toEqual([expected, expected]);
    expect(saves).toEqual([expected]);
    expect(unexpected).toEqual([]);
  });

  test(`history at ${width}px: review exact units, cancel then edit the buffer independently`, async ({ page }) => {
    const { reviews, saves, unexpected } = await open(page, width);
    await button(page, "Graph history").press("Enter");
    await button(page, "Custom").press("Enter");
    await page.getByLabel("Keep captured detail (hours)").fill("48");
    await page.getByLabel("Older interval (minutes)").fill("15");
    await page.getByLabel("Keep graph history (days)").fill("30");
    await fits(page);
    await button(page, "Review").press("Enter");
    await button(page, "Cancel").press("Enter");
    await expect(button(page, "Review")).toBeFocused();
    expect(reviews).toEqual([
      {
        ...edit,
        retention: [
          {
            target: { profile },
            graph: {
              tiers: [{ after_seconds: 172800, bucket_seconds: 900 }],
              retain_seconds: 2592000,
            },
          },
        ],
      },
    ]);
    await page.keyboard.press("Escape");
    await expect(button(page, "Graph history")).toBeFocused();
    await button(page, "Before an event").press("Enter");
    await button(page, "Custom").press("Enter");
    await page.getByLabel("Time before event (minutes)").fill("5");
    await page.getByLabel("Maximum readings per series").fill("300");
    await fits(page);
    await button(page, "Review buffer").press("Enter");
    await button(page, "Apply change").press("Enter");
    await expect(page.locator('[data-state="saved"]')).toBeVisible();
    expect(saves).toEqual([
      { ...edit, retention: [{ target: { profile }, pre_event: { seconds: 300, max_records: 300 } }] },
    ]);
    expect(unexpected).toEqual([]);
  });
}
