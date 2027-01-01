import { expect, test } from "@playwright/test";
import { printerFixture, snapmakerU1 } from "./printer-fixture";
import { publishedUrl, releaseManifest } from "./release-document";
import { groupLink } from "./shell-navigation";
import { expectLogin, expectUnauthorized, signIn } from "./sign-in";
import { remainingWeight } from "./spool-reading";
import { addSlotPrinter, addSlotSpool, expectLiveSlotSpool, openSlotDetails, slotWeight } from "./workshop-spool";

for (const width of [1280, 390]) {
  test(`signed-out navigation stops at sign-in without loading workshop content at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const privateRequests: string[] = [];
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/api/") && pathname !== "/api/sign-in") privateRequests.push(pathname);
    });
    for (const path of [
      "/",
      "/workspace",
      "/workspace/library",
      "/filament/spools",
      "/settings?category=projects",
      "/help",
    ]) {
      await expectLogin(page, path);
      await expect(page.getByRole("link", { name: "Continue with Sandbox" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Menu", includeHidden: true })).toHaveCount(0);
      await expect(page.getByRole("link", { name: "Back to workshop" })).toHaveCount(0);
    }
    expect(privateRequests).toEqual([]);
  });
}

test("sign-in choices expose only public methods after setup", async ({ request, baseURL }) => {
  const choices = await request.get("/api/sign-in", { maxRedirects: 0 });
  expect(choices.status()).toBe(200);
  expect(await choices.json()).toEqual({
    address: baseURL,
    passkeys: true,
    setup: false,
    providers: [{ id: expect.any(String), name: "Sandbox" }],
  });
});

test("private APIs, streams and installed Help assets reject a forged identity without redirecting", async ({
  request,
}) => {
  await expectUnauthorized(
    request,
    [
      "/api/session/permissions",
      "/api/printers",
      "/api/printers/events",
      "/api/printer-models",
      "/api/filament/spools",
      "/api/filament/events",
      "/api/projects/library",
      "/api/production/queue",
      "/filament/assets/apps/filament/help/index.json",
      "/projects/assets/apps/projects/help/index.json",
      "/assets/apps/printers/help/index.json",
    ],
    { "X-Prism3D-Role": "admin", "X-Prism3D-Profile": "d4464fe5-f670-41c5-a3a0-becd71e938ff" },
  );
});

test("the first Admin signs back in with the same provider", async ({ page }) => {
  await signIn(page);
  const access = await page.request.get("/api/session/permissions");
  expect(access.status()).toBe(200);
  expect(await access.json()).toEqual({ role: "admin", profile: expect.any(String), version: expect.any(Number) });
});

test("the phone shell opens and closes navigation without losing the running print", async ({ page }) => {
  await signIn(page);
  const long = "Garage enclosure printer by the back door";
  const file = "enclosure-lid-with-hinges-and-cable-pass-through-v12-final.gcode";
  await page.getByRole("button", { name: "Add printer" }).first().click();
  await page.getByLabel("Printer name").fill(long);
  await page.getByLabel("Address").fill("127.0.0.1:9090");
  await page.getByLabel("API key").fill("long-job-token");
  await page.getByRole("button", { name: "Connect" }).click();
  const name = page.getByRole("heading", { name: long, exact: true });
  await expect(name).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  const menu = page.getByRole("button", { name: "Menu" });
  const settings = page.getByRole("link", { name: "Settings" });
  await expect(settings).toBeHidden();
  await menu.click();
  await expect(settings).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await expect(menu).toBeFocused();

  // The card's own one-line clipping and full titles are checked in the isolated fleet suite.
  const card = page.getByRole("article").filter({ has: name });
  await expect(card.getByText(file, { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(menu).toBeHidden();
  await expect(settings).toBeVisible();
});

test("the desktop shell leaves space for fleet controls when a classic scrollbar takes width", async ({ page }) => {
  const printers = ["standby", "printing", "printing"].map((job_state, index) =>
    printerFixture({
      id: String(index),
      name: `Printer ${index + 1}`,
      model: snapmakerU1,
      status: "connected",
      job_state,
    }),
  );
  await page.route("**/api/printers", (route) => route.fulfill({ json: printers }));
  // The list here is made up, so the stack's change stream must not add the printers other tests
  // save to it: without the stream, the workshop reads this list on its timer.
  await page.route("**/api/printers/events", (route) => route.abort());
  await page.setViewportSize({ width: 1100, height: 900 });
  await signIn(page);
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  await page.getByRole("button", { name: "Printing: 2", exact: true }).click();

  // Model the space a classic scrollbar takes without depending on the runner's scrollbar style.
  await page.addStyleTag({ content: "main { padding-inline-end: calc(2.5rem + 16px); }" });
  const narrowHeading = await page.getByRole("heading", { name: "2 printers", exact: true }).boundingBox();
  const narrowGroup = await page.getByRole("combobox", { name: "Group by" }).boundingBox();
  if (!narrowHeading || !narrowGroup) throw new Error("Missing count or grouping control at narrow desktop width");
  expect(narrowHeading.y + narrowHeading.height).toBeLessThan(narrowGroup.y);
});

test("the sidebar theme follows the system and the keyboard, then navigation and a reload", async ({ page }) => {
  await signIn(page);
  await page.emulateMedia({ colorScheme: "light" });

  const theme = page.getByRole("complementary").getByRole("radiogroup", { name: "Theme" });
  const system = theme.getByRole("radio", { name: "System" });
  const lightChoice = theme.getByRole("radio", { name: "Light" });
  const darkChoice = theme.getByRole("radio", { name: "Dark" });
  const body = page.locator("body");
  const main = page.getByRole("main");
  const dark = "rgb(31, 36, 44)";
  const light = "rgb(246, 241, 231)";
  await expect(system).toBeChecked();
  await expect(body).toHaveCSS("background-color", light);
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(body).toHaveCSS("background-color", dark);
  await expect(main).toHaveCSS("color", "rgb(236, 238, 241)");
  await lightChoice.click();
  await expect(body).toHaveCSS("background-color", light);
  await expect(main).toHaveCSS("color", "rgb(35, 38, 45)");
  await expect(theme).toHaveCSS("color-scheme", "light");
  await expect(theme).toHaveCSS("background-color", light);
  await expect(theme).toHaveCSS("border", "1px solid rgb(221, 211, 193)");
  const lightSegment = lightChoice.locator("xpath=..");
  const darkSegment = darkChoice.locator("xpath=..");
  await expect(lightSegment).toHaveCSS("background-color", "rgb(255, 253, 248)");
  await expect(lightSegment).toHaveCSS("border", "1px solid rgb(138, 129, 114)");
  await expect(lightSegment.locator("svg")).toHaveCSS("stroke", "rgb(35, 38, 45)");
  await expect(darkSegment.locator("svg")).toHaveCSS("stroke", "rgb(95, 100, 110)");
  await lightChoice.press("ArrowRight");
  await expect(darkChoice).toBeFocused();
  await expect(darkChoice).toBeChecked();
  await expect(body).toHaveCSS("background-color", dark);
  await expect(theme).toHaveCSS("background-color", dark);
  await expect(theme).toHaveCSS("border", "1px solid rgb(61, 69, 82)");
  await expect(darkSegment).toHaveCSS("background-color", "rgb(39, 45, 55)");
  await expect(darkSegment).toHaveCSS("border", "1px solid rgb(125, 135, 150)");
  await expect(darkSegment.locator("svg")).toHaveCSS("stroke", "rgb(236, 238, 241)");
  await expect(lightSegment.locator("svg")).toHaveCSS("stroke", "rgb(164, 171, 183)");
  await expect(darkSegment).toHaveCSS("outline-color", "rgb(230, 233, 238)");

  const navigation = page.getByRole("navigation", { name: "Main" });
  await (await groupLink(navigation, "Printers", "All printers")).click();
  await expect(page.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();
  await expect(body).toHaveCSS("background-color", dark);
  await (await groupLink(navigation, "Filament", "My spools")).click();
  await expect(page.getByRole("heading", { name: "My spools", exact: true })).toBeVisible();
  await expect(body).toHaveCSS("background-color", dark);
  await page.reload();
  await expect(darkChoice).toBeChecked();
  await expect(body).toHaveCSS("background-color", dark);
});

test("Sign out in the sidebar ends the session", async ({ page }) => {
  await signIn(page);
  const signOut = page.getByRole("complementary").getByRole("button", { name: "Sign out" });
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
  await expect(page.getByRole("main").getByRole("button", { name: "Sign out" })).toHaveCount(0);
  await signOut.click();
  await expect(signOut).toHaveCount(0);
  await expectUnauthorized(page.request, ["/api/session/permissions", "/api/printers"]);
  await expectLogin(page, "/settings");
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toHaveCount(0);
});

test("every app uses the saved dark canvas before its bundles load", async ({ page }) => {
  await signIn(page);
  await page.emulateMedia({ colorScheme: "light" });
  await page.getByRole("radio", { name: "Dark" }).click();
  await expect(page.getByRole("radio", { name: "Dark" })).toBeChecked();

  // A slow load should not show a light page while waiting for the app styles or module.
  await page.route("**/assets/*.{js,css}", (route) => route.abort());
  for (const path of ["/", "/filament/", "/workspace/library"]) {
    const document = await page.goto(path, { waitUntil: "load" });
    expect(document?.ok(), path).toBe(true);
    const canvas = page.locator("html");
    await expect(canvas, path).toHaveCSS("color-scheme", "dark");
    await expect(canvas, path).toHaveCSS("background-color", "rgb(31, 36, 44)");
  }
});

test("an open printer slot shows its Filament spool, live weight, and link to the spool", async ({ page }) => {
  await signIn(page);
  await expectLiveSlotSpool(page);
});

test("a printer card remains usable when Filament cannot load and shows the spool after reload", async ({ page }) => {
  await signIn(page);
  const name = "Spool publication U1";
  const { path } = await addSlotSpool(page, await addSlotPrinter(page, name));
  const { apps } = await releaseManifest(page);
  expect(apps.map(({ id }) => id)).toEqual([
    "printers",
    "filament",
    "projects",
    "cad",
    "slicer",
    "production",
    "automations",
    "help",
    "settings",
  ]);
  const publication = new URL(await publishedUrl(page, "@prism3d/filament/spool"), page.url());
  expect(publication.origin).toBe(new URL(page.url()).origin);

  // Fail only the registered module's publication, not any service endpoint.
  await page.route(publication.href, (route) => route.fulfill({ status: 503 }));
  await page.reload();
  const details = await openSlotDetails(page, name);
  const unavailable = details
    .getByLabel("Filament unavailable", { exact: true })
    .or(details.getByLabel("Spool unavailable", { exact: true }));
  await expect(unavailable).toBeVisible();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(details.getByRole("link", { name: "Open spool →", exact: true })).toHaveCount(0);
  expect((await page.request.get(`/api${path}`)).status()).toBe(200);

  await page.unroute(publication.href);
  await page.reload();
  await openSlotDetails(page, name);
  await expect(unavailable).toHaveCount(0);
  await expect(remainingWeight(details)).toBeVisible();
  await expect(remainingWeight(details)).toHaveAttribute("value", String(slotWeight));
  await expect(details.getByRole("link", { name: "Open spool →", exact: true })).toHaveAttribute("href", path);
});
