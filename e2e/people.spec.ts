import { expect, type Locator, type Response, test } from "@playwright/test";
import { joinWorkshop, suspendUser } from "./owner-passkey";
import { signIn } from "./sign-in";

const peoplePath = "/api/people";
const invitesPath = `${peoplePath}/invites`;
type InviteRef = { id: string };
type Roster = { you: string | null; people: unknown[]; invites: InviteRef[] };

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
  const { id: otherId } = (await other.json()) as InviteRef;
  try {
    const create = people.getByRole("button", { name: "Create invite code" });
    const [made, refreshed] = await Promise.all([
      page.waitForResponse(responseTo("POST", invitesPath)),
      page.waitForResponse(responseTo("GET", peoplePath)),
      create.click(),
    ]);
    expect(made.status()).toBe(201);
    expect(refreshed.status()).toBe(200);
    const { id } = (await made.json()) as InviteRef;
    const { invites } = (await refreshed.json()) as Roster;
    expect(invites).toContainEqual(expect.objectContaining({ id: otherId }));

    const shown = people.getByRole("status");
    const code = shown.locator("code");
    await expect
      .poll(() => code.evaluate((el) => /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(el.textContent ?? "")))
      .toBe(true);
    await expect(create).toBeEnabled();
    await expect.poll(() => viewportRatio(code)).toBe(1);
    await expect(create).toBeFocused();

    // The rows hide the one-time code and can look identical. Use this page's roster order, not the workshop's total.
    const row = invites.findIndex((invite) => invite.id === id);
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
    const { invites: left } = (await remaining.json()) as Roster;
    expect(left.some((invite) => invite.id === otherId)).toBe(true);
    expect(left.some((invite) => invite.id === id)).toBe(false);
  } finally {
    await page.request.delete(`${invitesPath}/${otherId}`);
  }
});

function responseTo(method: string, path: string) {
  return (response: Response) => response.request().method() === method && new URL(response.url()).pathname === path;
}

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
