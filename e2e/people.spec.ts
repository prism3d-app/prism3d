import { type Browser, expect, type Locator, type Page, type Response, test } from "@playwright/test";
import { joinWorkshop, suspendUser } from "./owner-passkey";
import { expectUnauthorized, holdsPasskeys, signIn } from "./sign-in";

const peoplePath = "/api/people";
const invitesPath = `${peoplePath}/invites`;

function inviteId(value: unknown) {
  if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string" || !value.id)
    throw new Error("Missing invitation ID");
  return value.id;
}

function issuedInvite(value: unknown) {
  const id = inviteId(value);
  if (!value || typeof value !== "object" || !("link" in value) || !("code" in value))
    throw new Error("Incomplete invitation");
  const { link, code } = value;
  if (typeof link !== "string" || !link || typeof code !== "string" || !code)
    throw new Error("Invalid invitation details");
  return { id, link, code };
}

function invitationIds(value: unknown) {
  if (!value || typeof value !== "object" || !("invites" in value) || !Array.isArray(value.invites))
    throw new Error("Missing invitation list");
  return value.invites.map(inviteId);
}

test("the person who set the workshop up invites someone, then withdraws the invite", async ({ page }) => {
  await signIn(page);
  // In a short window, inserting the invite and its code can put the result below the fold.
  await page.setViewportSize({ width: 1280, height: 200 });
  const [listed] = await Promise.all([page.waitForResponse(responseTo("GET", peoplePath)), page.goto("/settings")]);
  expect(listed.status()).toBe(200);
  const { you, people: profiles } = await listed.json();
  expect(typeof you).toBe("string");
  expect(profiles).toContainEqual(
    expect.objectContaining({ id: you, name: "Ada", workshop_role: "admin", sign_ins: ["Sandbox"] }),
  );
  const people = page.getByRole("region", { name: "People", exact: true });
  const ownActions = people.getByRole("article").filter({ has: page.getByRole("link", { name: "Your sign-in" }) });
  await expect(ownActions).toHaveCount(1);
  await expect(ownActions).toHaveAccessibleName("Ada");
  await expect(people.getByRole("button", { name: "Add a device" })).toHaveCount(0);

  // Reproduce an invite made by another browser since this one loaded the roster.
  const other = await page.request.post(invitesPath);
  expect(other.status()).toBe(201);
  const otherId = inviteId(await other.json());
  try {
    const create = people.getByRole("button", { name: "Create invite code" });
    const [made, refreshed] = await Promise.all([
      page.waitForResponse(responseTo("POST", invitesPath)),
      page.waitForResponse(responseTo("GET", peoplePath)),
      create.click(),
    ]);
    expect(made.status()).toBe(201);
    expect(refreshed.status()).toBe(200);
    const id = inviteId(await made.json());
    const invites = invitationIds(await refreshed.json());
    expect(invites).toContain(otherId);

    const shown = people.getByRole("status");
    const code = shown.locator("code");
    await expect
      .poll(() => code.evaluate((el) => /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(el.textContent ?? "")))
      .toBe(true);
    await expect(create).toBeEnabled();
    await expect.poll(() => viewportRatio(code)).toBe(1);
    await expect(create).toBeFocused();

    // The rows hide the one-time code and can look identical. Use this page's roster order, not the workshop's total.
    const row = invites.indexOf(id);
    expect(row).toBeGreaterThanOrEqual(0);
    const open = people.getByRole("article").filter({ hasText: "Invite code" });
    await expect(open).toHaveCount(invites.length);
    const [withdrawn] = await Promise.all([
      page.waitForResponse(responseTo("DELETE", `${invitesPath}/${id}`)),
      open.nth(row).getByRole("button", { name: "Withdraw" }).click(),
    ]);
    expect(withdrawn.status()).toBe(204);
    await expect(shown).toHaveCount(0);
    const remaining = await page.request.get(peoplePath);
    expect(remaining.status()).toBe(200);
    const left = invitationIds(await remaining.json());
    expect(left).toContain(otherId);
    expect(left).not.toContain(id);
  } finally {
    await page.request.delete(`${invitesPath}/${otherId}`);
  }
});

function responseTo(method: string, path: string) {
  return (response: Response) => response.request().method() === method && new URL(response.url()).pathname === path;
}

const landing = "/login/invite";

async function issueLink(page: Page) {
  await signIn(page);
  await page.goto("/settings");
  const people = page.getByRole("region", { name: "People", exact: true });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(page.url()).origin });
  const created = page.waitForResponse(responseTo("POST", invitesPath));
  await people.getByRole("button", { name: "Create invite code" }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  const { id, link, code } = issuedInvite(await response.json());
  // Do not include a working link or code in assertion diagnostics.
  expect(link === `${new URL(page.url()).origin}${landing}#${code}`).toBe(true);
  for (const [name, value] of [
    ["Copy link", link],
    ["Copy code", code],
  ] as const) {
    await people.getByRole("button", { name, exact: true }).click();
    await expect
      .poll(() => page.evaluate(async (expected) => (await navigator.clipboard.readText()) === expected, value))
      .toBe(true);
  }
  await people.getByRole("button", { name: "Done", exact: true }).click();
  await expect(people.locator('[data-code="invite"]')).toHaveCount(0);
  return { id, link, code };
}

async function pending(page: Page, id: string) {
  const response = await page.request.get(peoplePath);
  expect(response.status()).toBe(200);
  return invitationIds(await response.json()).includes(id);
}

async function openInvitation(page: Page, link: string) {
  const preview = page.waitForResponse(responseTo("POST", landing));
  await page.evaluate((target) => location.assign(target), link);
  const result = await preview;
  expect(new URL(page.url()).hash.length).toBe(0);
  return result.status();
}

test("an invitation can be previewed, dismissed and used once on a second browser", async ({ page, browser }) => {
  const { link, code, id } = await issueLink(page);
  const origin = new URL(page.url()).origin;
  const visitor = await browser.newPage({ baseURL: origin, viewport: { width: 390, height: 844 } });
  try {
    const { cdp } = await holdsPasskeys(visitor);
    let exposed = false;
    visitor.on("request", (request) => {
      const url = new URL(request.url());
      exposed ||= url.origin !== origin || url.href.includes(code) || !!request.headers()["referer"]?.includes(code);
    });
    await visitor.goto("/login");
    expect(await openInvitation(visitor, link)).toBe(200);
    const join = visitor.getByRole("heading", { name: "Join this workshop", exact: true });
    await expect(join).toBeVisible();
    await expect(visitor.getByRole("textbox", { name: "Invite code" })).toHaveCount(0);
    await expectUnauthorized(visitor.request, [peoplePath]);
    expect(await pending(page, id)).toBe(true);
    await visitor.goto("/login");
    const history = await cdp.send("Page.getNavigationHistory");
    expect(history.entries.some(({ url }) => url.includes(code))).toBe(false);
    await visitor.goBack();
    await expect(visitor.getByRole("alert")).toHaveAttribute("data-error", "invite_link");
    await expect(visitor.getByRole("textbox")).toHaveCount(0);
    await visitor.goto("/login");
    expect(await openInvitation(visitor, link)).toBe(200);
    await expect(join).toBeVisible();
    await visitor.getByRole("textbox", { name: "Your name" }).fill("Rae");
    await visitor.getByRole("button", { name: "Join with a passkey", exact: true }).click();
    await expect(visitor.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();
    const permissions = await visitor.request.get("/api/session/permissions");
    expect(await permissions.json()).toMatchObject({ role: "user" });
    expect(await pending(page, id)).toBe(false);
    expect(await openInvitation(visitor, link)).toBe(409);
    await expect(visitor.getByRole("alert")).toBeVisible();
    expect(exposed).toBe(false);
  } finally {
    await visitor.close();
  }
});

test("an invitation never signs out the current person without confirmation", async ({ page }) => {
  const { link, id } = await issueLink(page);
  const before = await (await page.request.get("/api/session/permissions")).json();
  expect(await openInvitation(page, link)).toBe(200);
  await expect(page.getByRole("link", { name: "Go to the workshop" })).toBeVisible();
  expect(await (await page.request.get("/api/session/permissions")).json()).toEqual(before);
  expect(await pending(page, id)).toBe(true);
  const signedOut = page.waitForResponse(responseTo("POST", "/logout"));
  await page.getByRole("button", { name: "Sign out and use the invite" }).click();
  expect((await signedOut).status()).toBe(303);
  await expect(page.getByRole("heading", { name: "Join this workshop" })).toBeVisible();
  await expectUnauthorized(page.request, [peoplePath]);
});

async function expectInterruptedJoin(browser: Browser, link: string, interrupt: () => Promise<void>) {
  const visitor = await browser.newPage({ baseURL: new URL(link).origin });
  try {
    await holdsPasskeys(visitor);
    await visitor.goto("/login");
    expect(await openInvitation(visitor, link)).toBe(200);
    await visitor.getByRole("textbox", { name: "Your name" }).fill("Kai");
    const finish = "/login/passkey/join";
    await visitor.route(`**${finish}`, async (route) => {
      // The prompt has succeeded, but the Host hasn't committed the new profile yet.
      await interrupt();
      await route.continue();
    });
    const result = visitor.waitForResponse(responseTo("POST", finish));
    await visitor.getByRole("button", { name: "Join with a passkey", exact: true }).click();
    expect((await result).status()).toBe(409);
    await expect(visitor.getByRole("alert")).toHaveAttribute("data-error", "invite_unavailable");
    await expect(visitor.getByRole("textbox")).toHaveCount(0);
    await expectUnauthorized(visitor.request, [peoplePath]);
  } finally {
    await visitor.close();
  }
}

test("withdrawing an invitation while the recipient creates a passkey cancels enrollment", async ({
  page,
  browser,
}) => {
  const { link, id } = await issueLink(page);
  await expectInterruptedJoin(browser, link, async () => {
    const withdrawn = await page.request.delete(`${invitesPath}/${id}`);
    expect(withdrawn.status()).toBe(204);
  });
  expect(await pending(page, id)).toBe(false);
});

test("demoting the inviter while the recipient creates a passkey cancels enrollment", async ({ page, browser }) => {
  await signIn(page);
  const inviter = await browser.newPage({ baseURL: new URL(page.url()).origin });
  try {
    const { profile, version } = await joinWorkshop(page, inviter, "Remy", "/settings");
    const path = `${peoplePath}/${profile}/access`;
    await inviter.goto("about:blank");
    const promoted = await page.request.put(path, { data: { role: "admin", suspended: false, version } });
    expect(promoted.status()).toBe(204);
    await inviter.goto("/login?next=/settings");
    // Even an Admin cannot issue invitations from a shared session.
    await inviter.getByRole("checkbox", { name: "Remember this browser for 14 days" }).check();
    await inviter.getByRole("button", { name: "Sign in with a passkey" }).click();
    await expect(inviter).toHaveURL("/settings");
    const created = await inviter.request.post(invitesPath);
    expect(created.status()).toBe(201);
    const { link, id } = issuedInvite(await created.json());
    await expectInterruptedJoin(browser, link, async () => {
      const demoted = await page.request.put(path, {
        data: { role: "user", suspended: false, printer_ids: [], version: version + 1 },
      });
      expect(demoted.status()).toBe(204);
    });
    expect(await pending(page, id)).toBe(false);
    await expectUnauthorized(inviter.request, [peoplePath]);
  } finally {
    await inviter.close();
  }
});

test("the configured provider receives no invitation secret and a linked account leaves it pending", async ({
  page,
  browser,
}) => {
  const { link, code, id } = await issueLink(page);
  const origin = new URL(page.url()).origin;
  const visitor = await browser.newPage({ baseURL: origin });
  try {
    await visitor.goto("/login");
    expect(await openInvitation(visitor, link)).toBe(200);
    await visitor.getByRole("textbox", { name: "Your name" }).fill("A different display name");
    const submitted = visitor.waitForRequest(
      (request) => request.method() === "POST" && request.url() === `${origin}/login/join`,
    );
    let exposed = false;
    visitor.on("request", (request) => {
      exposed ||= request.url().includes(code) || !!request.headers()["referer"]?.includes(code);
      if (new URL(request.url()).origin !== origin) exposed ||= !!request.postData()?.includes(code);
    });
    await visitor.getByRole("button", { name: "Join with Sandbox" }).click();
    const request = await submitted;
    expect(new URLSearchParams(request.postData() ?? "").get("code") === code).toBe(true);
    await expect(visitor.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();
    const access = await (await visitor.request.get("/api/session/permissions")).json();
    expect(access).toEqual(await (await page.request.get("/api/session/permissions")).json());
    expect(await pending(page, id)).toBe(true);
    expect(exposed).toBe(false);
  } finally {
    await visitor.close();
    await page.request.delete(`${invitesPath}/${id}`);
  }
});

test("removal needs a new review after a grant change and a roster check after a lost reply", async ({
  page,
  browser,
}) => {
  await signIn(page);
  const user = await browser.newPage({ baseURL: new URL(page.url()).origin });
  try {
    const { profile, version } = await joinWorkshop(page, user, "Ellis", "/settings");
    const path = `${peoplePath}/${profile}`;
    await page.goto("/settings");
    const people = page.getByRole("region", { name: "People", exact: true });
    const row = people.getByRole("article", { name: "Ellis", exact: true });
    const remove = row.getByRole("button", { name: "Remove" });
    const dialog = page.getByRole("alertdialog", { name: "Remove Ellis?" });
    const confirm = dialog.getByRole("button", { name: "Remove" });
    await remove.click();
    await expect(dialog).toBeVisible();
    await suspendUser(page, profile, version);
    const refused = page.waitForResponse(responseTo("DELETE", path));
    await confirm.click();
    const conflict = await refused;
    expect(conflict.status()).toBe(409);
    expect(new URL(conflict.url()).search).toBe(`?version=${version}`);
    expect(conflict.request().postData()).toBeNull();
    await expect(dialog).toHaveCount(0);
    await expect(people.locator('[data-code="stale_access"]')).toBeVisible();
    await people.getByRole("button", { name: "Review current access" }).click();
    await expect(row.getByRole("combobox", { name: "Workshop role" })).toHaveValue("suspended");

    // Let the Host commit the new decision. Lose only the reply to the browser.
    await page.setViewportSize({ width: 390, height: 844 });
    const decisions: string[] = [];
    await page.route(
      (url) => url.pathname === path,
      async (route) => {
        const request = route.request();
        decisions.push(`${request.method()} ${new URL(request.url()).search}`);
        const response = await route.fetch();
        expect(response.status()).toBe(204);
        await route.abort();
      },
    );
    await remove.click();
    await confirm.click();
    await expect(dialog).toHaveCount(0);
    await expect(people.locator('[data-code="removal_unconfirmed"]')).toBeVisible();
    const checked = page.waitForResponse(responseTo("GET", peoplePath));
    await people.getByRole("button", { name: "Check People" }).click();
    expect((await checked).status()).toBe(200);
    await expect(people.getByRole("article", { name: "Ada", exact: true })).toBeVisible();
    await expect(row).toHaveCount(0);
    expect(decisions).toEqual([`DELETE ?version=${version + 1}`]);
  } finally {
    await user.context().close();
  }
});

// Report geometry, not the code that Playwright's element diagnostics would print.
function viewportRatio(code: Locator): Promise<number> {
  return code.evaluate(
    (el) =>
      new Promise((resolve) => {
        const observer = new IntersectionObserver(([entry]) => {
          observer.disconnect();
          resolve(entry?.intersectionRatio ?? 0);
        });
        observer.observe(el);
      }),
  );
}

test("an account the workshop does not know is asked for an invite code", async ({ page }) => {
  await page.goto("/login?error=unknown");
  await expect(page.getByRole("alert")).toHaveAttribute("data-error", "unknown");
  const code = page.getByRole("textbox", { name: "Invite code" });
  await expect(code).toBeVisible();
  await expect(page.getByRole("button", { name: "Join with Sandbox" })).toBeVisible();
});
