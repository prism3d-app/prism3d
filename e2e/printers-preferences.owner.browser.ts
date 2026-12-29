import { expect, type Page } from "@playwright/test";
import { onlyAppOrigin } from "./help-network";
import { test } from "./owner-session";
import { unmountedCapture } from "./standalone-capture";

test("Printers-only Settings handles a Capture bookmark without probing an uninstalled recorder", async ({ page }) => {
  await unmountedCapture(page, "Printers");
});

for (const width of [1356, 390]) {
  test(`published power-alert Help returns keyboard focus at ${width}px without control requests`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const writes: string[] = [];
    await page.goto("/settings?category=printers#printer-power-alerts");
    const offline = await onlyAppOrigin(page);
    page.on("request", (request) => {
      if (["POST", "PUT", "DELETE", "PATCH"].includes(request.method())) writes.push(request.url());
    });
    const card = page.getByRole("region", { name: "Printer power alerts" });
    const trigger = card.getByRole("button", { name: "Learn more" });
    await trigger.press("Enter");
    const panel = page.getByRole("dialog", { name: "Help" });
    const article = panel.getByRole("article", { name: "Send printer power alerts" });
    await expect(article.getByText("When an alert is sent")).toBeVisible();
    await expect(panel.getByRole("link", { name: "Open in Help" })).toHaveAttribute(
      "href",
      "/help/printers/power-alerts",
    );
    expect(await panel.evaluate((element) => element.matches(":modal"))).toBe(width === 390);
    await panel.getByRole("button", { name: "Close help" }).press("Enter");
    await expect(trigger).toBeFocused();
    expect(writes).toEqual([]);
    offline();
  });
}

function saving(page: Page, path: string) {
  return page.waitForResponse(
    (response) => new URL(response.url()).pathname === path && response.request().method() === "PUT",
  );
}

test("Settings changes the profile default; the Printers page only changes this visit", async ({ page }) => {
  const printer = await page.request.post("/api/printers", {
    data: { name: "Atlas", address: "127.0.0.1:9090", token: "idle-token" },
  });
  expect(printer.status()).toBe(201);
  const path = "/api/printers/display-preference";
  const { profile } = await (await page.request.get("/api/session/permissions")).json();
  if (typeof profile !== "string") throw new Error("Missing signed-in profile");
  const original = { default_view: "cards", profile_scope: profile };
  const saved = { default_view: "compact", profile_scope: profile };
  const writes: unknown[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === path && request.method() === "PUT") writes.push(request.postDataJSON());
  });
  await page.goto("/");
  const mode = page.getByRole("group", { name: "Fleet view" });
  const cards = mode.getByRole("button", { name: "Cards" });
  const compact = mode.getByRole("button", { name: "Compact" });
  const detail = page.getByRole("button", { name: "Show details, Atlas" });
  await expect(cards).toHaveAttribute("aria-pressed", "true");
  expect(await (await page.request.get(path)).json()).toEqual(original);

  await page.goto("/settings?category=printers");
  await page.getByRole("button", { name: "Default view: Cards" }).click();
  const chooser = page.getByRole("dialog", { name: "Default view" });
  const changed = saving(page, path);
  await chooser.getByRole("button", { name: "Compact" }).click();
  expect((await changed).status()).toBe(204);
  try {
    await expect(chooser).toBeHidden();
    await expect(page.getByRole("button", { name: "Default view: Compact" })).toBeFocused();
    expect(writes).toEqual([saved]);
    await page.goto("/");
    await expect(compact).toHaveAttribute("aria-pressed", "true");
    await detail.click();
    await page.getByRole("button", { name: "Add printer" }).click();
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("button", { name: "Hide details, Atlas" })).toBeVisible();
    await cards.click();
    await expect(cards).toHaveAttribute("aria-pressed", "true");
    await page.reload();
    await expect(compact).toHaveAttribute("aria-pressed", "true");
    await expect(detail).toHaveAttribute("aria-expanded", "false");
    expect(writes).toEqual([saved]);
    expect(await (await page.request.get(path)).json()).toEqual(saved);
  } finally {
    expect((await page.request.put(path, { data: original })).status()).toBe(204);
  }
});

test("the Maintenance default saves and reloads independently of the Fleet layout", async ({ page }) => {
  const path = "/api/printers/maintenance-preference";
  const original = await (await page.request.get(path)).json();
  expect(original.default_group).toBe("due");
  const fleet = await (await page.request.get("/api/printers/display-preference")).json();
  await page.goto("/settings?category=printers");
  const card = page.getByRole("region", { name: "Fleet display" });
  const group = card.getByRole("combobox", { name: "Default maintenance view" });
  await expect(group).toHaveValue("due");
  const changed = saving(page, path);
  await group.selectOption("printer");
  expect((await changed).status()).toBe(204);
  try {
    await page.reload();
    await expect(group).toHaveValue("printer");
    expect(await (await page.request.get(path)).json()).toEqual({ ...original, default_group: "printer" });
    expect(await (await page.request.get("/api/printers/display-preference")).json()).toEqual(fleet);
  } finally {
    expect((await page.request.put(path, { data: original })).status()).toBe(204);
  }
});

test("an Admin's workshop recording threshold survives a stale edit and reload", async ({ page }) => {
  const path = "/api/printers/recording-policy";
  const previous = await (await page.request.get(path)).json();
  await page.goto("/settings?category=printers");
  const card = page.getByRole("region", { name: "Print history" });
  const choice = card.getByRole("combobox", { name: "Record a print at" });
  await expect(card.getByText("Workshop", { exact: true })).toBeVisible();
  await expect(choice).toHaveValue("first_flow");
  const changed = saving(page, path);
  await choice.selectOption({ label: "Printer acceptance" });
  const response = await changed;
  expect(response.status()).toBe(200);
  const saved = await response.json();
  try {
    expect(saved.threshold).toBe("acceptance");
    const stale = await page.request.put(path, { data: previous });
    expect(stale.status()).toBe(409);
    expect(await stale.json()).toEqual({ error: "recording_policy" });
    await page.reload();
    await expect(choice).toHaveValue("acceptance");
    expect(await (await page.request.get(path)).json()).toEqual(saved);
  } finally {
    const restored = await page.request.put(path, { data: { threshold: "first_flow", revision: saved.revision } });
    expect(restored.status()).toBe(200);
    expect(await restored.json()).toMatchObject({ threshold: "first_flow" });
  }
});
