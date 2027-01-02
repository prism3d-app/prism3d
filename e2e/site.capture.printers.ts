import { expect, type Page } from "@playwright/test";
import { openSupplies, suppliesApi } from "./printers-parts-flow";

const api = "/api/printers";

async function maintenanceAccess(page: Page) {
  const response = await page.request.get("/api/session/permissions");
  expect(response.status()).toBe(200);
  const { profile, version } = (await response.json()) as { profile: string; version: number };
  return { "X-Prism3D-If-Maintenance-Access": `${profile}:${version}` };
}

export async function prepareMaintenanceCapture(page: Page) {
  const response = await page.request.get(api);
  expect(response.status()).toBe(200);
  const printers = (await response.json()) as { id: string; name: string }[];
  const atlas = printers.find(({ name }) => name === "Atlas");
  if (!atlas) throw new Error("Expected the seeded Atlas printer");
  const headers = await maintenanceAccess(page);
  const path = `${api}/${atlas.id}`;
  const due = "Inspect the nozzle";
  const next = "Lubricate the linear rails";
  const done = "Cleaned the print sheet";

  // Show a small, legible set of real custom reminders rather than every default task.
  for (const printer of printers) {
    const paused = await page.request.put(`${api}/${printer.id}/maintenance-recommendations`, {
      headers,
      data: { enabled: false },
    });
    expect(paused.status()).toBe(204);
  }
  const hours = await page.request.put(`${path}/maintenance-hours`, {
    headers,
    data: { source: "manual", seconds: 320 * 3600 },
  });
  expect(hours.status()).toBe(204);
  const reminders = [
    { task: { work: due, interval_count: 7, interval_unit: "days" }, last_done_on: "2026-12-21" },
    { task: { work: next, interval_hours: 200 }, last_done_on: null },
  ];
  for (const data of reminders) {
    const added = await page.request.post(`${path}/maintenance-tasks`, { headers, data });
    expect(added.status()).toBe(201);
  }
  const logged = await page.request.post(`${path}/maintenance`, {
    headers,
    data: { work: done, performed_on: "2026-12-29" },
  });
  expect(logged.status()).toBe(201);

  await page.goto("/printers/maintenance");
  await expect(
    page.getByRole("region", { name: "Due", exact: true }).getByRole("article", { name: due }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Coming up", exact: true }).getByRole("article", { name: next }),
  ).toBeVisible();
  await expect(page.getByRole("article", { name: done })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Recently done", exact: true })).toBeVisible();
  return page.locator("printers-maintenance");
}

export async function preparePartsCapture(page: Page) {
  const supplies = [
    { name: "Nozzle cleaning needles", category: "cleaning", on_hand: 1, reorder_level: 2, location: "Drawer A" },
    { name: "Activated carbon filters", category: "filters", on_hand: 3, reorder_level: 1, location: "Rack B" },
    { name: "Cable clips", category: "cables_and_fasteners", on_hand: 2, reorder_level: 1, location: "Drawer C" },
  ];
  for (const item of supplies) {
    const added = await page.request.post(suppliesApi, {
      data: { ...item, compatibility: { kind: "models", models: ["snapmaker-u1"] } },
    });
    expect(added.status()).toBe(201);
  }

  await openSupplies(page);
  const rows = page.getByRole("region", { name: "Inventory", exact: true });
  for (const { name, on_hand } of supplies) {
    const row = rows.getByRole("button", { name: new RegExp(name) });
    await expect(row).toContainText(`${on_hand} on hand`);
    await expect(row).toContainText("Snapmaker U1");
  }
  await expect(page.getByRole("button", { name: "Needs attention · 1" })).toBeVisible();
  return page.locator("printers-parts");
}
