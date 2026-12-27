import { expect, type Page, test } from "@playwright/test";
import { button, fits } from "./capture";
import { openSettings, retentionOptions } from "./fixture";

const device = { device: "meter", source: "bench", generation: "new" };
const retired = { ...device, generation: "old" };
const series = { device, channel: "00533003-26f6-4f73-a73a-c12ed82bdadd", capability: "power" };
const second = { ...series, channel: "spare" };
const binding = { resource: { place: "dryer" }, revision: "first", from: "2026-01-01T00:00:00Z", until: null };
const full = { sampling: "full", origin: { profile: "lab" } };
const history = { phase: "print", purpose: "history" };
const detector = { phase: "print", purpose: "detector" };
const off = { origin: "series", sampling: "off" };
const edit = {
  revision: "v1",
  workshop: [],
  profiles: [
    {
      id: "lab",
      name: "Lab",
      schedule: [
        { ...history, sampling: "full" },
        { ...detector, sampling: "full" },
      ],
    },
  ],
  assignments: [{ device, profile: "lab" }],
  devices: [],
  series: [
    { series, schedule: [{ ...history, sampling: "off" }] },
    { series: { ...series, device: retired }, schedule: [] },
  ],
  archives: [
    {
      profile: "lab",
      target: binding.resource,
      policy: { id: "local", revision: "one", approval: "original" },
      channels: [{ ...device, capability: "power", channel: series.channel, revision: binding.revision }],
      outcomes: ["succeeded"],
      retention_days: null,
      max_records: 10,
    },
  ],
  retention: [],
};
const channel = {
  series,
  phase: "print",
  bindings: [binding],
  effective: [
    { ...history, ...off },
    { ...detector, ...full },
  ],
  rules: [{ binding, rule: "drying", required: "every_reading", eligibility: "sufficient", interrupted: true }],
};
const data = {
  edit,
  retention_options: retentionOptions,
  phases: ["idle", "print"],
  purposes: ["history", "detector"],
  presets: [],
  channels: [
    channel,
    {
      ...channel,
      series: second,
      effective: [
        { ...history, ...full },
        { ...detector, ...full },
      ],
    },
  ],
};
const active = "Bench meter";
const display = [
  {
    series,
    device: active,
    reading: "Power in watts",
    bindings: [{ binding, name: "Sunlu dryer", rules: [{ rule: "drying", name: "High power" }] }],
  },
];
const retiredLabel = "Device meter · Source bench · Generation old";
const firstLabel = "Power in watts";

function first(page: Page) {
  return page.getByRole("group", { name: firstLabel });
}

async function open(page: Page, width: number) {
  await page.setViewportSize({ width, height: 844 });
  const saves: unknown[] = [];
  await page.route("**/api/settings/capture", (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { ...data, display } });
    expect(route.request().method()).toBe("PUT");
    saves.push(route.request().postDataJSON());
    return route.fulfill({ json: { revision: "v2" } });
  });
  const unexpected = await openSettings(page, "admin", "capture");
  await page.getByRole("link", { name: "Capture" }).press("Enter");
  await expect(button(page, active)).toBeVisible();
  return { saves, unexpected };
}

for (const width of [1280, 390]) {
  test(`Overrides at ${width}px: no optional apps, unavailable generation and keyboard return`, async ({ page }) => {
    const { saves, unexpected } = await open(page, width);
    await button(page, retiredLabel).press("Enter");
    await expect(page.getByRole("status")).toHaveAttribute("data-state", "unavailable");
    await expect(page.getByRole("link", { name: "Devices" })).toHaveCount(0);
    await expect(button(page, "Graph history")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(button(page, retiredLabel)).toBeFocused();
    await button(page, active).press("Enter");
    const graph = first(page).getByRole("button", { name: "Graph history" });
    await expect(graph).toHaveAttribute("data-origin", "series");
    await expect(graph).toHaveAttribute("data-sampling", "off");
    await fits(page);
    await graph.press("Enter");
    await expect(button(page, "Off")).toHaveAttribute("aria-pressed", "true");
    await button(page, "Inherit").press("Space");
    await page.route("**/api/settings/capture/preview", (route) =>
      route.fulfill({
        json: {
          revision: "v1",
          display,
          impacts: [{ series, bindings: [binding], changes: [{ ...history, before: off, after: full, rules: [] }] }],
          preserved: [],
        },
      }),
    );
    await button(page, "Review changes").press("Enter");
    await expect(first(page)).toHaveAttribute("data-profile", "lab");
    await expect(first(page)).toHaveAttribute("data-sampling", "full");
    await expect(button(page, "Reset to inherit")).toBeVisible();
    await expect(page.getByRole("link", { name: "Automations" })).toHaveCount(0);
    await fits(page);
    await page.keyboard.press("Escape");
    await expect(button(page, "Review changes")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(graph).toBeFocused();
    expect(saves).toEqual([]);
    expect(unexpected).toEqual([]);
  });

  test(`Overrides at ${width}px: history Off leaves masked readings and ordered input untouched`, async ({ page }) => {
    const { saves, unexpected } = await open(page, width);
    const previews: unknown[] = [];
    const change = { ...history, before: full, after: { origin: "device", sampling: "off" }, rules: [] };
    await page.route("**/api/settings/capture/preview", (route) => {
      previews.push(route.request().postDataJSON());
      return route.fulfill({
        json: {
          revision: "v1",
          display,
          impacts: [{ series: second, bindings: [binding], changes: [change] }],
          preserved: [{ series, ...history, ...off }],
        },
      });
    });
    await button(page, active).click();
    await first(page).getByRole("button", { name: "Graph history" }).click();
    await button(page, "This device").click();
    await button(page, "Off").click();
    await button(page, "Review changes").click();
    await expect(first(page)).toHaveAttribute("data-preserved", "true");
    await expect(page.getByRole("group", { name: "power · Channel spare" })).toHaveAttribute("data-origin", "device");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await fits(page);
    expect(previews).toEqual([{ ...edit, devices: [{ device, schedule: [{ ...history, sampling: "off" }] }] }]);
    expect(saves).toEqual([]);
    await button(page, "Turn off").press("Enter");
    await expect(page.getByRole("heading", { name: "Capture profiles" })).toBeFocused();
    expect(saves).toEqual(previews);
    expect(unexpected).toEqual([]);
  });

  test(`Overrides at ${width}px: interrupted input, insufficient detail, changed binding and lost access`, async ({
    page,
  }) => {
    const { unexpected } = await open(page, width);
    const change = {
      ...detector,
      before: full,
      after: { origin: "series", sampling: "on_change" },
      rules: [{ rule: "drying", binding, before: "sufficient", after: "too_coarse" }],
    };
    await page.route("**/api/settings/capture/preview", (route) =>
      route.fulfill({
        json: {
          revision: "v1",
          display,
          impacts: [{ series, bindings: [binding], changes: [change] }],
          preserved: [],
        },
      }),
    );
    await page.route("**/api/settings/capture", (route) =>
      route.request().method() === "GET"
        ? route.fallback()
        : route.fulfill({ status: 409, json: { code: "capture_changed" } }),
    );
    const input = first(page).getByRole("button", { name: "Ordered automation input" });
    await button(page, active).click();
    await input.click();
    await expect(page.getByRole("group", { name: "High power" })).toHaveAttribute("data-interrupted", "true");
    await button(page, "On change").click();
    await button(page, "Review changes").click();
    const warning = page.getByRole("alert");
    await expect(warning).toHaveAccessibleName("High power");
    await expect(warning.getByText("Sunlu dryer · Binding first · From 2026-01-01T00:00:00Z")).toBeVisible();
    await expect(warning).toHaveAttribute("data-eligibility", "too_coarse");
    await expect(warning).toHaveAttribute("data-interrupted", "true");
    await expect(warning).not.toHaveAccessibleDescription("");
    await fits(page);
    await button(page, "Apply change").click();
    await expect(warning).toHaveAttribute("data-code", "conflict");
    await expect(warning).toBeFocused();
    await expect(button(page, "Apply change")).toHaveCount(0);
    await button(page, "Reload").click();
    await button(page, active).click();
    await input.click();
    await expect(button(page, "Review changes")).toBeDisabled();
    const disabled = {
      ...change,
      after: off,
      rules: [{ rule: "drying", binding, before: "sufficient", after: "disabled" }],
    };
    await page.route("**/api/settings/capture/preview", (route) =>
      route.fulfill({
        json: {
          revision: "v1",
          display,
          impacts: [{ series, bindings: [binding], changes: [disabled] }],
          preserved: [],
        },
      }),
    );
    await button(page, "Off").click();
    await button(page, "Review changes").click();
    await expect(warning).toHaveAttribute("data-eligibility", "disabled");
    await expect(warning).not.toHaveAccessibleDescription("");
    await button(page, "Cancel").click();
    await page.route("**/api/settings/capture/preview", (route) => route.fulfill({ status: 403 }));
    await button(page, "Review changes").click();
    await expect(warning).toHaveAttribute("data-code", "denied");
    await expect(warning).toBeFocused();
    await expect(page.getByRole("group", { name: "High power" })).toHaveCount(0);
    await expect(page.getByText("Sunlu dryer", { exact: false })).toHaveCount(0);
    await expect(button(page, active)).toHaveCount(0);
    expect(unexpected).toEqual([]);
  });
}
