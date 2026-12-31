import { type Browser, expect, type Page, test } from "@playwright/test";
import { suspendUser } from "./owner-passkey";
import { assistant, connection } from "./place-sensors";
import { expectUnauthorized, holdsPasskeys, signIn, submitWithCode } from "./sign-in";

async function extendSharedSignIn(page: Page) {
  const endpoint = "/api/session/browser";
  // Bring forward only the warning displayed by the browser. The actual renewal
  // still has to succeed through the bundled proxy against a real Host session.
  await page.route(`**${endpoint}`, async (route) => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    const timing = await response.json();
    expect(timing.mode).toBe("shared");
    const now = Date.parse(response.headers()["date"] ?? "");
    await route.fulfill({ response, json: { ...timing, idle_deadline: new Date(now + 90_000).toISOString() } });
  });
  await page.reload();
  const warning = page.getByRole("heading", { name: "Still there?" });
  await expect(warning).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(warning).toBeVisible();
  const renewed = page.waitForResponse((response) => new URL(response.url()).pathname === `${endpoint}/extend`);
  await page.getByRole("button", { name: "Stay signed in" }).click();
  const outcome = await renewed;
  expect(outcome.status()).toBe(200);
  expect(outcome.headers()["set-cookie"]).toBeUndefined();
  await expect(warning).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Release updates" })).toBeVisible();
  await page.unroute(`**${endpoint}`);
  await page.setViewportSize({ width: 1280, height: 800 });
}

async function saveFromSharedBrowser(page: Page) {
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByText("Only in this tab", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Save design" });
  await dialog.getByRole("textbox", { name: "Design name" }).fill("Travel case");
  await dialog.getByRole("button", { name: /^New project/ }).click();
  await dialog.getByRole("textbox", { name: "Project name" }).fill("Shared browser designs");
  await dialog.getByRole("button", { name: "Create and save" }).click();
  await expect(page.getByText("Saved to Library", { exact: true })).toBeVisible();
  expect(await page.evaluate(async () => (await indexedDB.databases()).map(({ name }) => name))).not.toContain(
    "prism3d-cad",
  );
  expect(
    await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("prism3d-cad-lock:"))),
  ).toEqual([]);
}

test("someone invited joins with a passkey, then signs in with it again", async ({ page, browser }) => {
  await signIn(page);
  await page.goto("/settings");
  const people = page.locator("section.people");
  await people.getByRole("button", { name: "Create invite code" }).click();
  const code = (await people.getByRole("status").locator("code").textContent()) ?? "";

  const { baseURL } = test.info().project.use;
  const context = await browser.newContext(baseURL === undefined ? {} : { baseURL });
  const grace = await context.newPage();
  await holdsPasskeys(grace);
  await grace.goto("/login");
  await grace.getByText("Have an invite code?").click();
  await grace.getByRole("textbox", { name: "Invite code" }).fill(code);
  await grace.getByRole("textbox", { name: "Your name" }).fill("Grace");
  await grace.getByRole("button", { name: "Join with a passkey" }).click();
  await expect(grace.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();

  // Signed out, the passkey signs back in and goes on to the page asked for. The workshop is left
  // first: open, it would notice the session gone and send the page to sign-in on its own.
  await grace.goto("about:blank");
  await context.clearCookies();
  await grace.goto("/login?next=/settings");
  await expect(grace.getByRole("checkbox", { name: "Remember this browser for 14 days" })).not.toBeChecked();
  await grace.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(grace).toHaveURL("/settings");
  await expect(grace.getByRole("heading", { name: "Release updates" })).toBeVisible();
  await expect(assistant(grace)).toHaveCount(0);
  expect((await context.cookies()).find(({ name }) => name === "prism3d_session")?.expires).toBe(-1);
  await test.step("extend a shared session explicitly without changing its cookie", () => extendSharedSignIn(grace));

  // The bundled Projects service accepts the same Prism3D passkey session, without a second login.
  const projects = await grace.request.get("/api/projects/health", {
    headers: { "X-Prism3D-Profile": "not-a-profile" },
    maxRedirects: 0,
  });
  expect(projects.status()).toBe(200);
  expect(await projects.text()).toBe("ok");
  await test.step("save CAD to Library without storing a private browser draft", () => saveFromSharedBrowser(grace));

  // A return address off this site is never followed: sign-in lands on the workshop instead.
  await grace.goto("about:blank");
  await context.clearCookies();
  await grace.goto("/login?next=//example.com/");
  await grace.getByRole("checkbox", { name: "Remember this browser for 14 days" }).check();
  await grace.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(grace.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();
  expect(new URL(grace.url()).host).toBe(new URL(test.info().project.use.baseURL ?? "").host);
  expect((await context.cookies()).find(({ name }) => name === "prism3d_session")?.expires).toBeGreaterThan(
    Date.now() / 1000,
  );
  await context.close();
});

/** A second browser, with its own place to keep passkeys, on the workshop's sign-in page. */
async function newDevice(browser: Browser) {
  const { baseURL } = test.info().project.use;
  const context = await browser.newContext(baseURL === undefined ? {} : { baseURL });
  const page = await context.newPage();
  const keys = await holdsPasskeys(page);
  await page.goto("/login");
  return { context, page, ...keys };
}

test("signing out a synced browser closes its Workshop and Projects access but keeps the passkey", async ({
  page,
  browser,
}) => {
  await signIn(page);
  const invite = await page.request.post("/api/people/invites");
  expect(invite.status()).toBe(201);
  const owner = await newDevice(browser);
  const other = await newDevice(browser);
  try {
    await owner.page.getByText("Have an invite code?").click();
    await owner.page.getByRole("textbox", { name: "Invite code" }).fill((await invite.json()).code);
    await owner.page.getByRole("textbox", { name: "Your name" }).fill("Lee");
    await owner.page.getByRole("button", { name: "Join with a passkey" }).click();
    await expect(owner.page.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();

    const { credentials } = await owner.cdp.send("WebAuthn.getCredentials", { authenticatorId: owner.authenticatorId });
    const [credential] = credentials;
    if (!credential) throw new Error("No virtual passkey to sync");
    await other.cdp.send("WebAuthn.addCredential", { authenticatorId: other.authenticatorId, credential });
    await other.page.getByRole("button", { name: "Sign in with a passkey" }).click();
    await expect(other.page.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();
    const projects = "/api/projects/health";
    expect((await other.page.request.get(projects)).status()).toBe(200);

    await owner.page.goto("/settings?view=your-sign-in");
    await owner.page.getByRole("link", { name: /1 other browser/ }).click();
    const list = owner.page.getByRole("region", { name: "Signed-in browsers" });
    await list.getByRole("button", { name: "Sign out", exact: true }).click();
    await owner.page.getByRole("alertdialog").getByRole("button", { name: "Sign out that browser" }).click();
    await expect(list.getByRole("status")).toHaveAttribute("data-code", "signed_out_one");
    await expectUnauthorized(other.page.request, ["/api/session/permissions", projects]);
    expect((await owner.page.request.get(projects)).status()).toBe(200);

    await other.page.goto("/login");
    await other.page.getByRole("button", { name: "Sign in with a passkey" }).click();
    await expect(other.page.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();
    expect((await other.page.request.get(projects)).status()).toBe(200);
  } finally {
    await other.context.close();
    await owner.context.close();
  }
});

test("suspension cuts off the same User session across all three services", async ({ page, browser }) => {
  await signIn(page);
  const invite = await page.request.post("/api/people/invites");
  expect(invite.status()).toBe(201);
  const other = await newDevice(browser);
  await other.page.getByText("Have an invite code?").click();
  await other.page.getByRole("textbox", { name: "Invite code" }).fill((await invite.json()).code);
  await other.page.getByRole("textbox", { name: "Your name" }).fill("Robin");
  await other.page.getByRole("button", { name: "Join with a passkey" }).click();
  await expect(other.page.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();

  const user = other.page.request;
  const { profile, version, role } = await (await user.get("/api/session/permissions")).json();
  expect(role).toBe("user");
  const headers = { "X-Prism3D-Role": "admin", "X-Prism3D-Profile": profile };
  const reads = ["/api/printers", "/api/filament/spools", "/api/projects/library"];
  for (const path of reads) {
    const response = await user.get(path, { headers });
    expect(response.status()).toBe(200);
    expect(response.headers()["cache-control"]).toBe("private, no-store");
  }
  const preferences = [
    ["/api/printers/display-preference", { default_view: "cards" }],
    [
      "/api/printers/camera-preferences",
      { live_feeds: "all", max_live_feeds: 2, snapshot_interval_seconds: 10, show_without_camera: true },
    ],
  ] as const;
  for (const [path, defaults] of preferences) {
    const response = await user.get(path);
    expect(response.status()).toBe(200);
    expect(response.headers()["cache-control"]).toBe("no-store");
    expect(await response.json()).toEqual({ ...defaults, profile_scope: profile });
  }
  for (const path of [
    "/api/identity-providers",
    "/api/printers/overlay-tokens",
    "/api/settings/release-updates",
    "/api/filament/clients",
    "/api/projects/storage/settings",
    connection,
    `${connection}/devices`,
  ]) {
    expect((await user.get(path, { headers })).status()).toBe(403);
  }
  expect((await user.post("/api/people/invites", { headers })).status()).toBe(403);
  expect((await user.put("/api/filament/place-climate/ABC", { headers, data: {} })).status()).toBe(403);
  await suspendUser(page, profile, version);
  for (const path of reads) {
    expect((await user.get(path, { headers })).status()).toBe(401);
  }
  for (const [path] of preferences) {
    expect((await user.get(path)).status()).toBe(401);
  }
  await other.context.close();
});

test("a Library idea draft cannot be saved under a different signed-in profile", async ({ page, browser }) => {
  await signIn(page);
  await page.goto("/settings");
  const people = page.locator("section.people");
  await people.getByRole("button", { name: "Create invite code" }).click();
  const invite = (await people.getByRole("status").locator("code").textContent()) ?? "";
  const other = await newDevice(browser);
  await other.page.getByText("Have an invite code?").click();
  await other.page.getByRole("textbox", { name: "Invite code" }).fill(invite);
  await other.page.getByRole("textbox", { name: "Your name" }).fill("Sam");
  await other.page.getByRole("button", { name: "Join with a passkey" }).click();
  await expect(other.page.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();

  await page.goto("/workspace/library/import");
  await page.getByRole("button", { name: "Write an idea" }).click();
  const name = "Ada’s unsaved idea";
  await page.getByLabel("Project title", { exact: true }).fill(name);
  const submit = page.getByRole("button", { name: "Save to Library" });
  await expect(submit).toBeEnabled();
  // Another tab changed the session while this form was already open.
  await page.context().clearCookies();
  await page.context().addCookies(await other.context.cookies());
  const save = page.waitForResponse(
    (response) => response.url().endsWith("/api/projects/library/start") && response.request().method() === "POST",
  );
  await submit.click();
  expect((await save).status()).toBe(412);
  await other.page.goto("/workspace/library");
  await expect(other.page.getByRole("heading", { name: "Library", exact: true })).toBeVisible();
  await expect(other.page.getByRole("link", { name, exact: true })).toHaveCount(0);
  await other.context.close();
});

test("a code from Add a device puts a second passkey on the profile, and a lost one is removed", async ({
  page,
  browser,
}) => {
  await signIn(page);
  await page.goto("/settings");
  await page.locator("section.people").getByRole("button", { name: "Create invite code" }).click();
  const invite = (await page.locator("section.people").getByRole("status").locator("code").textContent()) ?? "";

  const first = await newDevice(browser);
  await first.page.getByText("Have an invite code?").click();
  await first.page.getByRole("textbox", { name: "Invite code" }).fill(invite);
  await first.page.getByRole("textbox", { name: "Your name" }).fill("Hedy");
  await first.page.getByRole("button", { name: "Join with a passkey" }).click();
  await expect(first.page.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();
  await first.page.goto("/settings");
  const personal = first.page.waitForResponse(
    (response) => new URL(response.url()).searchParams.get("scope") === "self",
  );
  await first.page.getByRole("link", { name: "Manage your sign-in" }).click();
  const account = await personal;
  expect(account.status()).toBe(200);
  expect((await account.json()).people).toMatchObject([{ name: "Hedy" }]);
  await expect(first.page.getByRole("heading", { name: "Hedy · Your sign-in" })).toBeVisible();
  await first.page.getByRole("button", { name: "Add a device" }).click();
  const code =
    (await first.page.locator("section.your-sign-in").getByRole("status").locator("code").textContent()) ?? "";

  const second = await newDevice(browser);
  await second.page.getByText("Adding a device?").click();
  await second.page.getByRole("textbox", { name: "Device or recovery code" }).fill(code);
  await second.page.getByRole("button", { name: "Add a passkey" }).click();
  await expect(second.page.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();

  // The new device signs in as Hedy, who now has two passkeys; it removes the first as lost.
  await second.page.goto("/settings?view=your-sign-in");
  const keys = second.page.getByRole("list", { name: "Hedy's passkeys" }).getByRole("listitem");
  await expect(keys).toHaveCount(2);
  await keys.first().getByRole("button", { name: "Remove" }).click();
  await second.page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await expect(keys).toHaveCount(1);
  await expect(keys.first().getByRole("button", { name: "Remove" })).toHaveCount(0);

  // The first device was signed in with the passkey removed, so its session is over.
  await first.page.goto("/settings");
  await expect(first.page).toHaveURL(/\/login/);
  await first.context.close();
  await second.context.close();
});

test("a saved recovery code replaces a lost passkey without changing the workshop profile", async ({
  page,
  browser,
}) => {
  await signIn(page);
  await page.goto("/settings");
  const people = page.getByRole("region", { name: "People" });
  await people.getByRole("button", { name: "Create invite code" }).click();
  const invitation = await people.getByRole("status").getByRole("code").textContent();
  if (!invitation) throw new Error("Missing workshop invitation");

  const first = await newDevice(browser);
  try {
    await first.page.getByText("Have an invite code?").click();
    await first.page.getByRole("textbox", { name: "Your name" }).fill("Nora");
    await submitWithCode(first.page.getByRole("button", { name: "Join with a passkey" }), invitation);
    await expect(first.page.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();
    const before = await first.page.request.get("/api/session/permissions");
    expect(before.status()).toBe(200);
    const access = await before.json();
    expect(access).toMatchObject({ role: "user", profile: expect.any(String) });

    await first.page.goto("/settings?view=your-sign-in");
    await first.page.getByRole("button", { name: "Recovery code" }).click();
    const saved = first.page.getByRole("status").filter({ has: first.page.getByRole("button", { name: "Done" }) });
    const backup = await saved.getByRole("code").textContent();
    if (!backup) throw new Error("Missing personal recovery code");
    await saved.getByRole("button", { name: "Done" }).click();
    await expect(saved).toHaveCount(0);
    await first.cdp.send("WebAuthn.clearCredentials", { authenticatorId: first.authenticatorId });

    const replacement = await newDevice(browser);
    try {
      await replacement.page.getByText("Adding a device?").click();
      await submitWithCode(replacement.page.getByRole("button", { name: "Add a passkey" }), backup);
      await expect(replacement.page.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();
      const after = await replacement.page.request.get("/api/session/permissions");
      expect(after.status()).toBe(200);
      expect(await after.json()).toMatchObject({
        profile: access.profile,
        role: access.role,
        printer_ids: access.printer_ids,
      });
      await replacement.page.goto("/settings?view=your-sign-in");
      await expect(replacement.page.getByRole("list", { name: "Nora's passkeys" }).getByRole("listitem")).toHaveCount(
        1,
      );
      await expectUnauthorized(first.page.request, ["/api/session/permissions"]);

      await replacement.page.getByRole("button", { name: "Sign out", exact: true }).click();
      await expect(replacement.page).toHaveURL("/login?stay=1");
      await replacement.page.getByRole("button", { name: "Sign in with a passkey" }).click();
      await expect(replacement.page.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();
      const signedIn = await replacement.page.request.get("/api/session/permissions");
      expect(signedIn.status()).toBe(200);
      expect(await signedIn.json()).toMatchObject({ profile: access.profile });
    } finally {
      await replacement.context.close();
    }
  } finally {
    await first.context.close();
  }
});
