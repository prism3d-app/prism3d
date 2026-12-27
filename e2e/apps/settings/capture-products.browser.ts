import { expect, type Page, test } from "@playwright/test";
import { samePage } from "../../same-page";
import { button, fits } from "./capture";
import { openSettings, retentionOptions } from "./fixture";

// Mirror the Host offers verified by the disposable capture_settings product tests.
// Installed activation and upgrades are separate (#478).
const products = {
  Printers: {
    phases: ["idle", "preparation", "print", "pause", "fault", "cooldown"],
    purposes: ["history", "pre_event", "archive"],
    target: { machine: "atlas" },
    readings: ["temperature", "fan_speed"],
  },
  Filament: {
    phases: ["idle"],
    purposes: ["history", "detector", "archive"],
    target: { place: "dryer" },
    readings: ["power", "energy"],
  },
};

type Product = keyof typeof products;

function offer(product: Product) {
  const { phases, purposes, target, readings } = products[product];
  const device = { source: "bench", generation: "one", device: "unit" };
  const cells = phases.flatMap((phase) => purposes.map((purpose) => ({ phase, purpose })));
  return {
    edit: {
      revision: "one",
      profiles: [{ id: "lab", name: "Lab", schedule: [] }],
      workshop: [],
      assignments: [],
      devices: [],
      series: [],
      retention: [],
    },
    phases,
    purposes,
    presets: [
      { name: "monitoring_only", schedule: cells.map((cell) => ({ ...cell, sampling: "off" })) },
      { name: "diagnostics", schedule: phases.map((phase) => ({ phase, purpose: "history", sampling: "full" })) },
      { name: "full_archival", schedule: phases.map((phase) => ({ phase, purpose: "archive", sampling: "full" })) },
    ],
    channels: readings.map((capability) => ({
      series: { device, capability, channel: capability },
      phase: "idle",
      bindings: [{ resource: target, revision: "v1", from: "2026-01-01T00:00:00Z", until: null }],
      rules: [],
      effective: cells.map((cell) => ({ ...cell, origin: "workshop", sampling: "off" })),
    })),
    retention_options: retentionOptions,
    archive_options: {
      channels: readings.map((capability) => ({
        target,
        channel: { ...device, capability, channel: capability, revision: "v1" },
      })),
      policies: [{ name: "Local", policy: { id: "local", revision: "one", approval: "approved" } }],
      max_channels: 2,
      max_records: 100,
      max_retention_days: 7,
    },
  };
}

async function profile(page: Page, product: Product) {
  await page.route("**/api/settings/capture", (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: offer(product) }) : route.fallback(),
  );
  const unexpected =
    product === "Filament"
      ? await openSettings(page, "admin", "capture", "standalone-filament")
      : await openSettings(page, "admin", "capture");
  await page.getByRole("link", { name: "Capture" }).press("Enter");
  await button(page, "Lab").press("Enter");
  await expect(page.getByRole("textbox", { name: "Profile name" })).toHaveValue("Lab");
  return unexpected;
}

async function selectOutcome(page: Page, outcome: "Interrupted" | "Failed") {
  await page.getByRole("checkbox", { name: outcome }).press("Space");
  await button(page, "Keep outcomes").press("Enter");
  await button(page, "Selected readings").press("Enter");
  await expect(button(page, "Keep readings")).toBeDisabled();
  await expect(page.getByRole("checkbox")).toHaveCount(2);
  await fits(page);
}

for (const width of [1280, 390]) {
  test(`Standalone Printers at ${width}px offers print buffers and failed prints, not dryer inputs`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const unexpected = await profile(page, "Printers");
    await expect(button(page, "Before an event")).toBeEnabled();
    await button(page, "Printing").press("Enter");
    await expect(button(page, "Pre-event")).toBeEnabled();
    await expect(button(page, "Ordered automation input")).toHaveCount(0);
    await button(page, "Back").press("Enter");
    await expect(button(page, "Printing")).toBeFocused();
    await button(page, "Session archives").press("Enter");
    await button(page, "Print outcomes").press("Enter");
    await selectOutcome(page, "Failed");
    await page.getByRole("checkbox", { name: /temperature/ }).press("Space");
    await expect(button(page, "Keep readings")).toBeEnabled();
    expect(unexpected).toEqual([]);
  });

  test(`Standalone Filament at ${width}px offers detector inputs and drying, not print controls`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const unexpected = await profile(page, "Filament");
    await expect(button(page, "Printing")).toHaveCount(0);
    await expect(button(page, "Before an event")).toHaveCount(0);
    await button(page, "Idle").press("Enter");
    await expect(button(page, "Ordered automation input")).toBeEnabled();
    await expect(button(page, "Pre-event")).toHaveCount(0);
    await button(page, "Back").press("Enter");
    await expect(button(page, "Idle")).toBeFocused();
    await button(page, "Session archives").press("Enter");
    await button(page, "Drying outcomes").press("Enter");
    await expect(page.getByRole("checkbox", { name: "Failed" })).toHaveCount(0);
    await selectOutcome(page, "Interrupted");
    await page.getByRole("checkbox", { name: /power/ }).press("Space");
    await expect(button(page, "Keep readings")).toBeEnabled();
    expect(unexpected).toEqual([]);
  });
}

const prefix = "/api/hassio_ingress/fixture-491";

for (const product of ["Printers", "Filament"] as const) {
  test(`${product} first use: monitoring preset reviews only the supported cells`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const data = offer(product);
    const proposals: unknown[] = [];
    await page.route("**/api/settings/capture", (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ json: { ...data, edit: { ...data.edit, profiles: [] }, channels: [] } })
        : route.fallback(),
    );
    await page.route("**/api/settings/capture/preview", (route) => {
      proposals.push(route.request().postDataJSON());
      return route.fulfill({ json: { revision: "one", impacts: [], preserved: [] } });
    });
    const unexpected = await openSettings(page, "admin", "capture");
    await page.getByRole("link", { name: "Capture" }).press("Enter");
    await button(page, "Monitoring only").press("Enter");
    const name = page.getByRole("textbox", { name: "Profile name" });
    await expect(name).toBeFocused();
    await name.fill("Observe");
    await button(page, "Review changes").press("Enter");
    await expect(button(page, "Apply change")).toBeEnabled();
    const changes = page.locator("[data-phase][data-purpose]");
    await expect(changes).toHaveCount(product === "Printers" ? 18 : 3);
    const excluded =
      product === "Printers" ? '[data-purpose="detector"]' : '[data-purpose="pre_event"], [data-phase="print"]';
    await expect(page.locator(excluded)).toHaveCount(0);
    expect(proposals).toMatchObject([{ profiles: [{ name: "Observe", schedule: data.presets[0]?.schedule }] }]);
    await fits(page);
    await page.keyboard.press("Escape");
    await expect(button(page, "Review changes")).toBeFocused();
    expect(unexpected).toEqual([]);
  });

  test(`${product} ingress keeps the Capture editor and history under the Supervisor path`, async ({ page }) => {
    await page.setViewportSize({ width: product === "Filament" ? 390 : 1280, height: 844 });
    const unexpected: string[] = [];
    const settings = `${prefix}/settings`;
    await page.route("**/api/**", async (route) => {
      const { pathname, origin } = new URL(route.request().url());
      if (route.request().method() === "GET") {
        if (pathname === settings && route.request().isNavigationRequest()) {
          // Supervisor strips its external prefix before serving the app document.
          return route.continue({ url: `${origin}/settings` });
        }
        if (pathname === `${prefix}/api/session/permissions`) {
          return route.fulfill({ json: { role: "admin", profile: "fixture", version: 1, printer_ids: null } });
        }
        if (pathname === `${prefix}/api/settings/capture`) {
          return route.fulfill({ json: offer(product) });
        }
      }
      unexpected.push(pathname);
      return route.abort();
    });
    await page.goto(`${settings}?capture${product === "Filament" ? "&standalone-filament" : ""}`);
    const capture = page.getByRole("link", { name: "Capture" });
    const bookmark = `${settings}?category=capture`;
    await expect(capture).toHaveAttribute("href", bookmark);
    const same = samePage(page);
    await capture.press("Enter");
    await expect(page).toHaveURL(bookmark);
    await button(page, "Lab").press("Enter");
    const name = page.getByRole("textbox", { name: "Profile name" });
    await name.fill("Ingress draft");
    await page.getByRole("link", { name: "General" }).press("Enter");
    await expect(page).toHaveURL(settings);
    await expect(name).toBeHidden();
    await page.goBack();
    await expect(page).toHaveURL(bookmark);
    await expect(capture).toBeFocused();
    await expect(name).toHaveValue("Ingress draft");
    same();
    expect(unexpected).toEqual([]);
  });
}
