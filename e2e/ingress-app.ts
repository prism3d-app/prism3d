import { expect, type Page, test } from "@playwright/test";
import { finishSession, planSession, targets, viewSession } from "./assisted-drying";
import { guardIngress, permissions, type Session, session } from "./ingress-session";
import {
  assistant,
  automatic,
  configureDetection,
  connection,
  dryerReadings,
  monitorDryer,
  noOverflow,
  withDryer,
} from "./place-sensors";
import { publishedUrl, releaseManifest } from "./release-document";
import { samePage } from "./same-page";
import { groupLink } from "./shell-navigation";
import { remainingWeight } from "./spool-reading";
import { invoiceFlow } from "./standalone-ai";
import { unmountedCapture } from "./standalone-capture";
import { vendorInvoice } from "./standalone-shell";

const clients = "/api/filament/clients";
const addresses = "/api/filament/spoolman/addresses";
const places = "/api/filament/places";
const settings = "/settings?category=filament";

test("a Capture bookmark without a recorder stays in Filament Settings under Supervisor ingress", async ({ page }) => {
  const admin = await session(page.request, "admin");
  const check = await guardIngress(page, admin);
  await page.setViewportSize({ width: 390, height: 844 });
  await unmountedCapture(page, "Filament", admin.prefix);
  await check();
});

async function sensors(
  page: Page,
  action: "missing" | "recover" | "disconnect" | "reset" | "heat" | "standby" | "power-missing",
) {
  expect((await page.request.post(`/fixture/sensors/${action}`)).status()).toBe(204);
}

async function sensorStats(page: Page) {
  return (await page.request.post("/fixture/sensors/stats")).json();
}

async function observe(
  page: Page,
  user: Session,
  path: string,
  action: "heat" | "standby" | "power-missing",
  expected: object[] = [{ status: action === "heat" ? "active" : "review" }],
) {
  // Wake a fresh HA snapshot on each poll. Startup may take the host's
  // five-second idle check, and confirmation requires *two* fresh samples.
  const sessions = async () => (await (await user.api(path, 200)).json()).sessions;
  await expect
    .poll(
      async () => {
        await sensors(page, action);
        return sessions();
      },
      { timeout: 12_000, intervals: [500] },
    )
    .toMatchObject(expected);
  const [run] = await sessions();
  return run;
}

async function unassignedRun(page: Page, user: Session, path: string) {
  const active = await observe(page, user, path, "heat");
  expect(active).toMatchObject({ peak_watts: 241, ended_at: null, spools: [] });
  const review = await observe(page, user, path, "standby");
  expect(review).toMatchObject({
    id: active.id,
    reason: "unassigned",
    started_at: active.started_at,
    detected_start: active.started_at,
    ended_at: expect.any(String),
    corrected: false,
    spools: [],
  });
  expect(review.detected_end).toBe(review.ended_at);
  expect(Date.parse(review.ended_at) - Date.parse(review.started_at)).toBeGreaterThanOrEqual(1000);
  expect(review.energy_kwh).toBeCloseTo(0.0001, 6);
  return review;
}

async function interruptedRun(page: Page, user: Session, place: string) {
  const path = `${automatic}/${place}`;
  const active = await observe(page, user, path, "heat");
  const review = await observe(page, user, path, "power-missing");
  expect(review).toMatchObject({
    id: active.id,
    reason: "interrupted",
    started_at: active.started_at,
    ended_at: null,
    detected_end: null,
    energy_kwh: null,
  });
  await page.goto(`${user.prefix}/filament/places/${place}`);
  const opener = page.getByRole("button", { name: "Review", exact: true });
  await opener.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Review drying session" });
  await expect(dialog.getByLabel("Finished")).toHaveValue("");
  await noOverflow(page, dialog);
  await dialog.getByRole("button", { name: "Decide later" }).press("Enter");
  await expect(opener).toBeFocused();
  // With both pages closed, only the host takes snapshots. A third read
  // means it has published two sustained high samples since the outage.
  await page.goto("about:blank");
  await expect
    .poll(
      async () => {
        await sensors(page, "heat");
        return (await sensorStats(page)).snapshots;
      },
      { timeout: 8_000, intervals: [500] },
    )
    .toBeGreaterThanOrEqual(3);
  expect((await (await user.api(path, 200)).json()).sessions).toMatchObject([review]);
}

async function openParticipantPicker(page: Page, prefix: string) {
  await page.getByRole("button", { name: "Review", exact: true }).press("Enter");
  const review = page.getByRole("dialog", { name: "Review drying session" });
  const dialog = page.getByRole("dialog", { name: "Correct session" });
  const add = dialog.getByRole("button", { name: "Add a spool", exact: true });
  const picker = page.getByRole("dialog", { name: "Add a spool to this session" });
  // Let the real stock read complete only after exercising the disabled button.
  let releaseStock = () => {};
  const stock = new Promise<void>((resolve) => {
    releaseStock = resolve;
  });
  await page.route(
    (url) => url.pathname === `${prefix}${places}`,
    async (route) => {
      await stock;
      await route.fallback();
    },
    { times: 1 },
  );
  try {
    await review.getByRole("button", { name: "Add spools", exact: true }).press("Enter");
    await expect(add).toBeDisabled();
    await add.press("Enter");
    await expect(picker).toBeHidden();
  } finally {
    releaseStock();
  }

  // Keyboard press does not wait for enablement or queue an activation.
  await expect(add).toBeEnabled();
  await expect(picker).toBeHidden();
  await add.press("Enter");
  await expect(picker).toBeVisible();
  return { dialog, picker };
}

async function addParticipant(page: Page, user: Session, code: string) {
  const { dialog, picker } = await openParticipantPicker(page, user.prefix);
  await picker.getByRole("searchbox", { name: "Find a spool" }).fill(code);
  await picker.getByRole("button", { name: code }).press("Enter");
  const interval = page.getByRole("dialog", { name: code });
  await expect(interval.getByLabel("In from")).not.toHaveValue("");
  await expect(interval.getByLabel("Out at")).not.toHaveValue("");
  await noOverflow(page, interval);
  await interval.getByRole("button", { name: "Save", exact: true }).press("Enter");
  await dialog.getByRole("button", { name: "Save changes", exact: true }).press("Enter");
  await expect(dialog).toBeHidden();
}

async function assignRun(page: Page, user: Session, place: string) {
  const path = `${automatic}/${place}`;
  const code = await addSpool(user, "Cobalt");
  const spool = `/api/filament/spools/${code}`;
  const { id, revision, started_at, ended_at } = await unassignedRun(page, user, path);
  await page.goto(`${user.prefix}/filament/places/${place}`);
  await addParticipant(page, user, code);
  const { sessions } = await (await user.api(path, 200)).json();
  expect(sessions).toMatchObject([
    {
      id,
      status: "recorded",
      corrected: true,
      detected_start: started_at,
      detected_end: ended_at,
      spools: [{ code, started_at, ended_at }],
    },
  ]);
  expect(sessions[0].revision).not.toBe(revision);
  const history = async () => (await (await user.api(spool, 200)).json()).drying;
  expect(await history()).toMatchObject([
    {
      place: { code: place },
      started_at,
      automatic_session_id: id,
      corrected: true,
      session_peak_watts: 241,
      temperature_celsius: null,
      from_ams: false,
    },
  ]);
  await page.goto(`${user.prefix}/filament/spools/${code}`);
  const drying = page.getByRole("region", { name: "Drying" });
  await expect(drying.getByText(/Detected automatically/)).toBeVisible();
  await noOverflow(page);
  await drying.getByRole("button", { name: /Correct session/ }).press("Enter");
  const correct = page.getByRole("dialog", { name: "Correct session" });
  await correct.getByRole("button", { name: "Discard session" }).press("Enter");
  const discard = page.getByRole("dialog", { name: "Discard session?" });
  await noOverflow(page, discard);
  await discard.getByRole("button", { name: "Discard session" }).press("Enter");
  await expect(drying.getByText(/Detected automatically/)).toHaveCount(0);
  expect(await history()).toEqual([]);
}

const dryerTest = test.extend<{ dryer: { phone: Page; user: Session; place: string } }>({
  dryer: async ({ page, browser, baseURL }, use) => {
    const admin = await session(page.request, "admin");
    const phone = await browser.newPage({
      ...(baseURL === undefined ? {} : { baseURL }),
      viewport: { width: 390, height: 844 },
    });
    const user = await session(phone.request, "user");
    const checkAdmin = await guardIngress(page, admin);
    const checkUser = await guardIngress(phone, user);
    try {
      await withDryer(page, admin, async ({ place }) => {
        const path = `${automatic}/${place}`;
        try {
          await configureDetection(page, place, admin.prefix);
          await page.goto("about:blank");
          await use({ phone, user, place });
          expect(await sensorStats(page)).toMatchObject({ serviceCalls: 0 });
        } finally {
          await sensors(page, "reset");
          const { sessions } = await (await admin.api(path, 200)).json();
          for (const { id, revision, status } of sessions) {
            if (status !== "active") await admin.api(`${path}/${id}?revision=${revision}`, 204, { method: "DELETE" });
          }
        }
      });
      await checkAdmin();
      await checkUser();
    } finally {
      await phone.close();
    }
  },
});

dryerTest("the App detects drying without an open page and a User can review it on a phone", async ({ dryer }) => {
  const { phone, user, place } = dryer;
  await test.step("assign an empty run and check its spool history", () => assignRun(phone, user, place));
  await test.step("a lost reading is not standby", () => interruptedRun(phone, user, place));
});

dryerTest("assisted drying uses the same plan when power confirms a finish or goes missing", async ({ dryer }) => {
  const { phone, user, place } = dryer;
  const path = `${automatic}/${place}`;
  const code = await addSpool(user, "Honey");
  const history = async () => (await (await user.api(`/api/filament/spools/${code}`, 200)).json()).drying;
  await phone.goto(`${user.prefix}/filament/places/${place}`);
  const id = await planSession(phone, place, code);
  const dialog = await viewSession(phone);
  await observe(phone, user, path, "heat", [{ id, ...targets, watts: 241, peak_temperature_celsius: 46 }]);
  await expect(dialog).toContainText("46 °C");
  const saved = await observe(phone, user, path, "standby", [{ id, status: "recorded", ...targets }]);
  await expect(dialog).toContainText("Power stayed at standby");
  await expect(dialog.getByRole("button", { name: "Finish session" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close" }).press("Enter");
  expect(await history()).toMatchObject([
    {
      automatic_session_id: id,
      ...targets,
      detected_finish: true,
      peak_temperature_celsius: 46,
      temperature_celsius: null,
    },
  ]);
  await user.api(`${path}/${id}?revision=${saved.revision}`, 204, { method: "DELETE" });

  const detected = await observe(phone, user, path, "heat");
  await planSession(phone, place, code, detected.id);
  await viewSession(phone);
  await observe(phone, user, path, "power-missing", [{ id: detected.id, status: "active", power_interrupted: true }]);
  await expect(dialog).toContainText("The timer continues");
  await finishSession(phone, place, detected.id);
  expect(await history()).toMatchObject([{ automatic_session_id: detected.id, ...targets, detected_finish: false }]);
});

async function sensorStatus(page: Page, user: Session, expected: "connected" | "disconnected") {
  await expect
    .poll(
      async () => {
        const response = await user.api(`${connection}/status`, 200);
        // Never put a leaked credential into a failed assertion's output.
        const sensitive = /url|token|supervisor|:\/\/|[0-9a-f]{64}/i.test(await response.text());
        expect(sensitive).toBe(false);
        return (await response.json()).state;
      },
      { timeout: 30_000, intervals: [250, 500, 1000] },
    )
    .toBe(expected);
  await page.goto(`${user.prefix}/settings`);
  const card = assistant(page);
  const label = expected === "connected" ? "Connected" : "Disconnected · retrying";
  await expect(card.getByText(label, { exact: true })).toBeVisible();
  await expect(card.getByRole("textbox")).toHaveCount(0);
  await expect(card.getByLabel(/token/i)).toHaveCount(0);
  await expect(card.getByRole("button", { name: /connection|try now|test and save/i })).toHaveCount(0);
  await noOverflow(page);
}

test("App sensor loss and recovery never interrupt ingress identity or stock", async ({ page, browser, baseURL }) => {
  // A transient outage spans the host's scheduled heartbeat and retry.
  test.setTimeout(90_000);
  const admin = await session(page.request, "admin");
  const phone = await browser.newPage({
    ...(baseURL === undefined ? {} : { baseURL }),
    viewport: { width: 390, height: 844 },
  });
  const user = await session(phone.request, "user");
  const checkAdmin = await guardIngress(page, admin);
  const checkUser = await guardIngress(phone, user);
  try {
    await admin.api(connection, 404);
    await sensorStatus(page, admin, "connected");
    await withDryer(page, admin, async (binding) => {
      await sensorStatus(phone, user, "connected");
      await expect(assistant(phone).getByRole("button", { name: /sensor|Dryer probe/ })).toHaveCount(0);
      await monitorDryer(phone, binding, "user", user.prefix);
      try {
        await sensors(page, "missing");
        await dryerReadings(phone, user.prefix, "Unavailable");
        await sensorStatus(phone, user, "connected");
        await sensors(page, "recover");
        await dryerReadings(phone, user.prefix, "37% RH");

        await sensors(page, "disconnect");
        await sensorStatus(phone, user, "disconnected");
        expect(await (await user.api(permissions, 200)).json()).toMatchObject({
          role: "user",
          profile: user.profile,
        });
        await phone.goto(`${user.prefix}/filament/places/${binding.place}`);
        await expect(phone.getByRole("button", { name: "Record drying" })).toBeVisible();
        await expect(phone.getByRole("list", { name: "External climate" }).getByText("Unavailable")).toHaveCount(4);
      } finally {
        await sensors(page, "reset");
      }
      await sensorStatus(phone, user, "connected");
      await dryerReadings(phone, user.prefix, "41% RH");
    });
    await checkAdmin();
    await checkUser();
  } finally {
    await phone.close();
  }
});

async function appSettings(page: Page, user: Session, role: "admin" | "user") {
  await page.getByRole("link", { name: "Settings", exact: true }).press("Enter");
  await expect(page).toHaveURL(`${user.prefix}/settings`);
  await expect(page.getByText(/Home Assistant manages sign-in/)).toBeVisible();
  const releases = page.getByRole("region", { name: "Release updates" });
  await expect(releases.getByText("Home Assistant handles updates for this App.")).toBeVisible();
  await expect(releases.getByRole("switch")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: /^(Sign-in|Your sign-in|People|Network)$/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /passkey|invite code|recovery code|sign out/i })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /^(Sign in|Printers|Workspace|Library|Discover)$/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Workspace", exact: true })).toHaveCount(0);
  const categories = page.getByRole("navigation", { name: "Settings categories" });
  await expect(categories.getByRole("link")).toHaveText(
    role === "admin" ? ["General", "Filament", "Notifications", "Storage"] : ["General", "Filament", "Storage"],
  );
  await categories.getByRole("link", { name: "General" }).press("Tab");
  const filament = categories.getByRole("link", { name: "Filament" });
  await expect(filament).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(user.prefix + settings);
  await page.reload();
  await expect(filament).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("region", { name: "Invoice reading" })).toBeVisible();
}

test("an Admin can save a disabled destination through Supervisor without Printers or a Core token", async ({
  page,
}) => {
  const admin = await session(page.request, "admin");
  const check = await guardIngress(page, admin);
  await page.goto(`${admin.prefix}/settings#notifications`);
  await page.getByRole("button", { name: "Add destination" }).press("Enter");
  await page.getByRole("button", { name: "Home Assistant", exact: true }).press("Enter");
  await page.getByLabel("Display name").fill("Workshop notices");
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  await page.getByRole("button", { name: "Check and save" }).press("Enter");
  const destination = page.getByRole("button", { name: "Workshop notices" });
  await expect(destination).toBeEnabled();
  await page.reload();
  await destination.press("Enter");
  await expect(page.getByRole("switch", { name: "Enable Workshop notices" })).not.toBeChecked();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await page.getByRole("button", { name: "Remove destination" }).click();
  await expect(page.getByRole("button", { name: "Add destination" })).toBeEnabled();
  await expect(destination).toHaveCount(0);
  await check();
});

test("the App opens inventory, catalog and Admin settings without a local account", async ({ page }) => {
  const admin = await session(page.request, "admin");
  const check = await guardIngress(page, admin);
  await page.goto(`${admin.prefix}/`);
  await expect(page).toHaveURL(`${admin.prefix}/filament/spools`);
  await expect(page.getByRole("link", { name: "Add a spool", exact: true })).toBeVisible();
  await page.getByRole("complementary").getByRole("link", { name: "Automations", exact: true }).click();
  await expect(page).toHaveURL(`${admin.prefix}/automations`);
  await expect(page.getByRole("heading", { level: 1, name: "Automations" })).toBeVisible();
  const inventoryNav = page.getByRole("navigation", { name: "Main" });
  await (await groupLink(inventoryNav, "Filament", "Catalog")).press("Enter");
  await expect(inventoryNav.getByRole("link", { name: "Catalog", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  const search = page.getByRole("searchbox", { name: "Search the catalog" });
  await search.fill("bambu basic");
  await expect(page).toHaveURL(`${admin.prefix}/filament/catalog?q=bambu+basic`);
  await page.reload();
  await expect(search).toHaveValue("bambu basic");
  await page.getByRole("listitem").first().getByRole("heading", { level: 2 }).getByRole("link").press("Enter");
  await expect(page.getByRole("region", { name: "Colors" })).toBeVisible();
  await appSettings(page, admin, "admin");
  await expect(page.getByRole("button", { name: "Register a client" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Add an address" })).toBeEnabled();
  await page.getByRole("link", { name: "Storage", exact: true }).click();
  await expect(page).toHaveURL(`${admin.prefix}/settings?category=storage`);
  await expect(page.getByRole("button", { name: "Check all" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "New projects" })).toHaveCount(0);

  for (const path of [
    "/login",
    "/api/people",
    "/api/sign-in",
    "/api/filament/v1/spools",
    "/spoolman/api/v1/spool",
    "/api/settings/release-updates",
    "/api/filament/tailscale",
    "/api/filament/trusted-proxies",
  ]) {
    await admin.api(path, 404);
  }
  await admin.api("/logout", 404, { method: "POST" });
  await check();
});

test("a User can maintain inventory from a phone, not administer integrations", async ({ page, request }) => {
  const admin = await session(request, "admin");
  const user = await session(page.request, "user");
  expect(user.profile).not.toBe(admin.profile);
  const check = await guardIngress(page, user);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${user.prefix}/filament/places`);
  await page.getByRole("button", { name: "+ Place", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add a place" });
  const name = "Ingress shelf";
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByRole("button", { name: "Shelf", exact: true }).click();
  await dialog.getByRole("button", { name: "Add place" }).click();
  await expect(page.getByRole("region", { name })).toBeVisible();
  const inventory = await (await admin.api(places, 200)).json();
  const shelf = inventory.places.find((place: { name: string }) => place.name === name);
  expect(shelf).toMatchObject({ kind: "shelf", code: expect.any(String) });
  await page.goto(`${user.prefix}/filament/places/${shelf.code}`);
  await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  await menu.press("Enter");
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
  await menu.press("Enter");
  await appSettings(page, user, "user");
  await expect(page.getByRole("heading", { name: /^(Filament API clients|Spoolman-compatible API)$/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^(Register a client|Add an address)$/ })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  const headers = {
    "X-Ingress-Path": admin.prefix,
    "X-Remote-User-Id": admin.id,
    "X-Remote-User-Groups": "system-admin",
    "X-Prism3D-Profile": admin.profile,
    "X-Prism3D-Role": "admin",
  };
  const access = await user.api(permissions, 200, { headers });
  expect(await access.json()).toMatchObject({ role: "user", profile: user.profile });
  await user.api(clients, 403, { headers });
  await user.api(addresses, 403, { headers });
  await user.api("/api/storage/admin", 403, { headers });
  await page.getByRole("link", { name: "Storage", exact: true }).click();
  const notice = page.locator("#storage").getByRole("status");
  await expect(notice).toHaveAttribute("data-state", "user");
  await expect(notice).toBeVisible();
  await expect(page.getByRole("button", { name: "Check all" })).toHaveCount(0);
  const data = { name: "Not permitted", network: "192.0.2.77" };
  await user.api(addresses, 403, { headers, method: "POST", data });
  const allowed = await (await admin.api(addresses, 200)).json();
  expect(allowed.addresses).not.toContainEqual(expect.objectContaining({ name: data.name }));
  await check();
});

async function addSpool(user: Session, color: string): Promise<string> {
  const created = await user.api("/api/filament/spools", 201, {
    method: "POST",
    data: {
      custom: {
        from: null,
        values: { brand: "Acme", "filament.name": "Matte", "filament.material": "PLA", "color.name": color },
      },
      starting_weight_grams: 1000,
      bought_as: "spool",
      size: { weight: 1000, diameter: 1.75, refill: false },
    },
  });
  return (await created.json()).spools[0].code;
}

test("manual stock, scanned returns and vendor invoices need no AI", async ({ page }) => {
  const user = await session(page.request, "user");
  const check = await guardIngress(page, user);
  const code = await addSpool(user, "Moss");
  await page.goto(`${user.prefix}/filament/s/${code}`);
  await expect(page).toHaveURL(`${user.prefix}/filament/spools/${code}`);
  await expect(page.getByRole("heading", { name: "Moss" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Moss" })).toBeVisible();
  const nav = page.getByRole("navigation", { name: "Main" });
  const same = samePage(page);
  await (await groupLink(nav, "Filament", "Places")).click();
  await expect(page).toHaveURL(`${user.prefix}/filament/places`);
  await (await groupLink(nav, "Filament", "My spools")).click();
  await expect(page).toHaveURL(`${user.prefix}/filament/spools/${code}`);
  await expect(page.getByRole("heading", { name: "Moss" })).toBeVisible();
  same();
  await vendorInvoice(page, user.prefix);
  await check();
});

test("an ingress spool deep link loads the standalone publication and frame under its prefix", async ({ page }) => {
  const user = await session(page.request, "user");
  const check = await guardIngress(page, user);
  const code = await addSpool(user, "Ochre");
  const spoolScript = page.waitForResponse((response) =>
    new URL(response.url()).pathname.endsWith("/elements/filament-spool.js"),
  );
  await page.goto(`${user.prefix}/filament/spools/${code}`);
  const reading = remainingWeight(page.getByRole("region", { name: "Weight", exact: true }));
  await expect(reading).toHaveAttribute("value", "1000");
  const path = `${user.prefix}/filament/assets/apps/filament/elements/filament-spool.js`;
  expect(await publishedUrl(page, "@prism3d/filament/spool")).toBe(path);
  const response = await spoolScript;
  expect(new URL(response.url()).pathname).toBe(path);
  expect(response.status()).toBe(200);
  expect((await releaseManifest(page)).apps.map(({ id }) => id)).toEqual([
    "filament",
    "automations",
    "help",
    "settings",
  ]);
  const nav = page.getByRole("navigation", { name: "Main" });
  const inventory = nav.getByRole("link", { name: "My spools", exact: true });
  await expect(inventory).toHaveAttribute("href", `${user.prefix}/filament/spools`);
  await expect(inventory).toHaveAttribute("aria-current", "page");
  await expect(nav.getByRole("link")).toHaveCount(3);
  await check();
});

test("Help bookmarks and the sidebar stay under the Supervisor ingress prefix", async ({ page }) => {
  const user = await session(page.request, "user");
  const check = await guardIngress(page, user);
  const article = `${user.prefix}/help/filament/find-spool`;
  const bookmark = `${article}#search-your-inventory`;
  await page.goto(bookmark);
  const main = page.getByRole("main");
  await expect(main.getByRole("article")).toBeVisible();
  const contents = main.getByRole("navigation", { name: "Help contents" });
  await expect(contents.getByRole("link", { name: "Find a spool" })).toHaveAttribute("href", article);
  const help = page.getByRole("complementary").getByRole("link", { name: "Help", exact: true });
  await expect(help).toHaveAttribute("aria-current", "page");
  await expect(help).toHaveAttribute("href", `${user.prefix}/help`);
  const same = samePage(page);
  const nav = page.getByRole("navigation", { name: "Main" });
  await (await groupLink(nav, "Filament", "My spools")).click();
  await expect(page).toHaveURL(`${user.prefix}/filament/spools`);
  await help.click();
  await expect(page).toHaveURL(bookmark);
  await expect(main.getByRole("article")).toBeVisible();
  await help.click();
  await expect(page).toHaveURL(`${user.prefix}/help`);
  await expect(main.getByRole("heading", { name: "Help", level: 1 })).toBeVisible();
  const groups = ["General", "Filament", "Automations", "Settings"];
  for (const name of groups) {
    await expect(main.getByRole("region", { name }).getByRole("listitem").first()).toBeVisible();
  }
  await expect(main.getByRole("region")).toHaveCount(groups.length);
  await expect(main.getByRole("region", { name: "Automations" }).getByRole("link")).toHaveAttribute(
    "href",
    `${user.prefix}/help/automations/automations`,
  );
  await (await groupLink(nav, "Filament", "My spools")).click();
  await expect(page).toHaveURL(`${user.prefix}/filament/spools`);
  await page.goBack();
  await expect(main.getByRole("heading", { name: "Help", level: 1 })).toBeVisible();
  same();
  await check();
});

test("a tab cannot save its draft under a switched Home Assistant session", async ({ page }) => {
  const user = await session(page.request, "admin");
  await page.goto(user.prefix + settings);
  await page.getByRole("button", { name: "Add an address" }).click();
  await page.getByRole("textbox", { name: "Address" }).fill("192.0.2.99");
  await page.getByRole("textbox", { name: "What it is" }).fill("Previous account");
  const other = await session(page.request, "admin");
  const response = page.waitForResponse((r) => r.url().endsWith(addresses) && r.request().method() === "POST");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  expect((await response).status()).toBe(401);
  await expect(page.getByRole("alert")).toContainText("Filament can't tell who you are");
  expect((await (await other.api(addresses, 200)).json()).addresses).not.toContainEqual(
    expect.objectContaining({ name: "Previous account" }),
  );
});

test("a verified Supervisor session cannot use cached access when Core is unavailable", async ({ page }) => {
  const user = await session(page.request, "user");
  const check = await guardIngress(page, user);
  const data = { kind: "dryer", name: "Unverified dryer" };
  await user.api(places, 200);
  try {
    expect((await page.request.post("/fixture/core/offline")).status()).toBe(204);
    await user.api(permissions, 503);
    const denied = await page.goto(`${user.prefix}/filament/spools`);
    expect(denied?.status()).toBe(503);
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(page.locator("script, prism3d-frame, a")).toHaveCount(0);
    await user.api("/filament/assets/apps/filament/help/index.json", 503);
    await user.api(places, 503);
    await user.api(places, 503, { method: "POST", data });
  } finally {
    expect((await page.request.post("/fixture/core/online")).status()).toBe(204);
  }
  const recovered = await user.api(permissions, 200);
  expect(await recovered.json()).toMatchObject({ role: "user", profile: user.profile });
  const inventory = await (await user.api(places, 200)).json();
  expect(inventory.places).not.toContainEqual(expect.objectContaining({ name: data.name }));
  await page.reload();
  await expect(page.getByRole("link", { name: "Add a spool", exact: true })).toBeVisible();
  await check();
});

test("stale Admin headers and disabled accounts cannot read or change state", async ({ page, request }) => {
  const admin = await session(page.request, "admin");
  const other = await session(request, "admin");
  const data = { network: "192.0.2.5", name: "Fixture scale" };
  const added = await admin.api(addresses, 201, { method: "POST", data });
  const entry = await added.json();
  const path = `${addresses}/${entry.id}`;
  const remove = { method: "DELETE" };
  await admin.api(clients, 200);
  await admin.change("demote");
  await admin.api(permissions, 403);
  await admin.api(places, 403);
  await admin.api(path, 403, remove);
  await admin.change("refresh");
  const current = await admin.api(permissions, 200);
  expect(await current.json()).toMatchObject({ role: "user", profile: admin.profile });
  await admin.api(places, 200);
  await admin.api(path, 403, remove);
  await admin.change("disable");
  await admin.api(permissions, 403);
  await admin.api("/filament/assets/apps/filament/help/index.json", 403);
  await admin.api(places, 403);
  await admin.api(places, 403, { method: "POST", data: { kind: "dryer", name: "Disabled" } });
  const inventory = await (await other.api(places, 200)).json();
  expect(inventory.places).not.toContainEqual(expect.objectContaining({ name: "Disabled" }));
  const saved = await (await other.api(addresses, 200)).json();
  expect(saved.addresses).toContainEqual(expect.objectContaining({ id: entry.id, name: data.name }));
  await other.api(path, 204, remove);
});

test("expired ingress clears an open Settings page and never falls back to login", async ({ page }) => {
  const user = await session(page.request, "user");
  const check = await guardIngress(page, user);
  await page.goto(user.prefix + settings);
  const invoice = page.getByRole("region", { name: "Invoice reading" });
  await expect(invoice).toBeVisible();
  await user.change("expire");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("alert")).toContainText("Filament can't tell who you are");
  await expect(invoice).toBeHidden();
  await expect(page.getByRole("link", { name: "Sign in" })).toHaveCount(0);
  await expect(page).toHaveURL(user.prefix + settings);
  await user.api(permissions, 401);
  await user.api("/filament/spools", 401);
  await user.api("/api/ai/providers", 401);
  await check();
});

test("only Admins manage the local reader; same-name users have separate invoice choices", async ({
  page,
  browser,
  baseURL,
}) => {
  const desktop = await browser.newPage({ ...(baseURL === undefined ? {} : { baseURL }) });
  const admin = await session(desktop.request, "admin");
  const user = await session(page.request, "user");
  await page.setViewportSize({ width: 390, height: 844 });
  const check = await guardIngress(page, user);
  const checkAdmin = await guardIngress(desktop, admin);
  const providers = "/api/ai/providers";
  const choices = "/api/ai/models/invoice";
  const read = "/api/ai/invoices/read?model=preferred";
  const data = {
    kind: "openai_compatible",
    address: "http://invoice-reader:11434/v1",
    confirmed_host: "invoice-reader:11434",
  };
  await user.api(providers, 403, { method: "POST", data });
  await invoiceFlow(desktop, page, user.prefix);
  await checkAdmin();
  const photo = Buffer.from("\x89PNG\r\n\x1a\n invented receipt", "binary");
  const upload = { method: "POST", data: photo };
  expect(await (await admin.api(read, 409, upload)).json()).toMatchObject({ code: "no_model" });
  await desktop.close();
  await user.change("disable");
  await user.api(providers, 403);
  await user.api(choices, 403);
  await user.api(read, 403, upload);
  await user.api("/api/ai/invoices/read?model=backup", 403, upload);
  await check();
});
