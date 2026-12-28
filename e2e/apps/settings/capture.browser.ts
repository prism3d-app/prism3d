import { expect, type Page, test } from "@playwright/test";
import type { SettingsRoute } from "../../../shared/web/src/settings";
import { samePage } from "../../same-page";
import { button, fits } from "./capture";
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

async function open(page: Page) {
  const unexpected = await openSettings(page, "admin", "capture");
  const link = page.getByRole("link", { name: "Capture" });
  await link.press("Enter");
  await expect(link).toHaveAttribute("aria-current", "page");
  return unexpected;
}

test("a User cannot open or probe Capture, even with installation support and a bookmark", async ({ page }) => {
  const unexpected = await openSettings(page, "user", "capture");
  await page.goto("/settings?capture&category=capture");
  await expect(page.getByRole("link", { name: "General" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("link", { name: "Capture" })).toHaveCount(0);
  expect(unexpected).toEqual([]);
});

// Replace both public inputs in the same document. Reloading would hide a leaked visit or cached read.
async function changeSession(page: Page, role: "admin" | "user", profile: string) {
  await page.route("**/api/people", (route) => route.fulfill({ json: { you: profile, people: [], invites: [] } }));
  await page.evaluate(
    async ({ specifier, role, profile }) => {
      const { runtimeFor }: typeof import("../../../shared/web/src/runtime") = await import(specifier);
      const runtime = runtimeFor(document);
      const route = document.querySelector<SettingsRoute>("settings-page");
      if (!route?.settingsContext || !runtime.session) throw new Error("Expected an active Settings visit");
      const epoch = runtime.session.epoch + 1;
      const access =
        role === "admin" ? { role, profile, version: 1 } : { role, profile, version: 1, printer_ids: null };
      runtime.setSession({ epoch, access });
      route.settingsContext = { ...route.settingsContext, session: runtime.session };
    },
    { specifier: "@prism3d/shared/runtime", role, profile },
  );
}

test("losing access during an edit never exposes the private profile or draft to the next session", async ({
  page,
}) => {
  const privateProfile = { id: "private", name: "Private bench", schedule: [] };
  const draft = "Unsaved private schedule";
  const requests: unknown[] = [];
  await page.route("**/api/settings/capture**", async (route) => {
    const request = route.request();
    const profile = request.headers()["x-filament-if-profile"];
    requests.push([profile, request.method(), new URL(request.url()).pathname]);
    if (request.method() !== "GET") return route.fulfill({ status: 403, json: { code: "forbidden" } });
    const profiles = profile === "fixture" ? [privateProfile] : [];
    return route.fulfill({ json: { ...capture, edit: { ...edit, profiles } } });
  });
  const unexpected = await open(page);
  await button(page, privateProfile.name).press("Enter");
  await page.getByLabel("Profile name").fill(draft);
  await button(page, "Review changes").press("Enter");
  const alert = page.getByRole("alert");
  await expect(alert).toHaveAttribute("data-code", "denied");
  await expect(alert).toBeFocused();
  await expect(page.getByLabel("Profile name")).toHaveCount(0);
  await expect(button(page, "Apply change")).toHaveCount(0);

  const same = samePage(page);
  await changeSession(page, "user", "visitor");
  await expect(page.getByRole("link", { name: "General" })).toHaveAttribute("aria-current", "page");
  await expect(page.locator("settings-capture")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Capture" })).toHaveCount(0);
  await changeSession(page, "admin", "replacement");
  await expect(page.locator('settings-capture [data-state="empty"]')).toBeVisible();
  await expect(button(page, privateProfile.name)).toHaveCount(0);
  await button(page, "New profile").press("Enter");
  await expect(page.getByLabel("Profile name")).toHaveValue("");
  same();
  const persisted = await page.evaluate(() =>
    JSON.stringify([location.href, history.state, localStorage, sessionStorage]),
  );
  for (const secret of [privateProfile.name, draft]) expect(persisted).not.toContain(secret);
  expect(requests).toEqual([
    ["fixture", "GET", "/api/settings/capture"],
    ["fixture", "POST", "/api/settings/capture/preview"],
    ["replacement", "GET", "/api/settings/capture"],
  ]);
  expect(unexpected).toEqual([]);
});

test("an unavailable owner and a stale preview require a fresh read and review, never a blind save", async ({
  page,
}) => {
  const alert = page.getByRole("alert");
  const review = button(page, "Review changes");
  const apply = button(page, "Apply change");
  const previews: unknown[] = [];
  const saves: unknown[] = [];
  const profile = { id: "bench", name: "Bench", schedule: [] };
  const latest = { ...edit, revision: "new", profiles: [{ ...profile, name: "Other edit" }] };
  await page.route("**/api/settings/capture", async (route) => {
    if (route.request().method() === "GET") {
      const current = previews.length ? latest : { ...edit, profiles: [profile] };
      return route.fulfill({ json: { ...capture, edit: current } });
    }
    saves.push(route.request().postDataJSON());
    return route.fulfill({ json: { revision: "saved" } });
  });
  await page.route("**/api/settings/capture", (route) => route.fulfill({ status: 503 }), { times: 1 });
  await page.route("**/api/settings/capture/preview", async (route) => {
    previews.push(route.request().postDataJSON());
    if (previews.length === 1) return route.fulfill({ status: 409, json: { code: "capture_changed" } });
    return route.fulfill({ json: { revision: latest.revision, impacts: [], preserved: [] } });
  });
  const unexpected = await open(page);
  await expect(alert).toHaveAttribute("data-code", "unavailable");
  await expect(alert).toBeFocused();
  await expect(button(page, "New profile")).toHaveCount(0);
  await button(page, "Try again").press("Enter");
  await button(page, "Bench").press("Enter");
  await page.getByLabel("Profile name").fill("Stale");
  await review.press("Enter");
  await expect(alert).toHaveAttribute("data-code", "conflict");
  await expect(alert).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(apply).toHaveCount(0);
  await button(page, "Reload").press("Enter");
  await button(page, "Other edit").press("Enter");
  await expect(review).toBeDisabled();
  await page.getByLabel("Profile name").fill("Reviewed");
  await review.press("Enter");
  await expect(apply).toBeVisible();
  expect(previews).toEqual([
    { ...edit, profiles: [{ ...profile, name: "Stale" }] },
    { ...latest, profiles: [{ ...profile, name: "Reviewed" }] },
  ]);
  expect(saves).toEqual([]);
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
