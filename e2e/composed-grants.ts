import { expect, type Page } from "@playwright/test";
import { joinWorkshop } from "./owner-passkey";
import { expectUnauthorized } from "./sign-in";

const permissions = "/api/session/permissions";
const people = (page: Page) => page.getByRole("region", { name: "People", exact: true });
const access = (profile: string) => `/api/people/${profile}/access`;
const confirm = (page: Page) => page.getByRole("alertdialog").getByRole("button", { name: "Save access" });

type Role = "admin" | "user" | "suspended";

async function expectSignInForSettings(page: Page) {
  await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();
  await expect
    .poll(() => {
      const url = new URL(page.url());
      return { path: url.pathname, next: url.searchParams.get("next") };
    })
    .toEqual({ path: "/login", next: "/settings" });
  await expectUnauthorized(page.request, [permissions]);
}

async function review(page: Page, name: string, current: Role, role: Role) {
  const row = people(page).getByRole("article", { name, exact: true });
  await row.getByRole("button", { name: `Change access for ${name}` }).click();
  await row.getByRole("combobox", { name: "Workshop role" }).selectOption(role);
  if (role === "user") {
    await expect(row.getByRole("button", { name: "Review access" })).toBeDisabled();
    await row.getByRole("radio", { name: "No printers" }).check();
  }
  await row.getByRole("button", { name: "Review access" }).click();
  const dialog = page.getByRole("alertdialog", { name: `Review access for ${name}` });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("group", { name: "Current access" })).toHaveAttribute("data-role", current);
  const next = dialog.getByRole("group", { name: "Proposed access" });
  await expect(next).toHaveAttribute("data-role", role);
  if (role === "user") await expect(next).toHaveAttribute("data-scope", "none");
  if (current !== "suspended") await expect(dialog.locator('[data-consequence="hold-work"]')).toBeVisible();
  await expect(confirm(page)).toBeEnabled();
  await confirm(page).scrollIntoViewIfNeeded();
  await expect(confirm(page)).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
}

async function save(page: Page, profile: string, expected = 204) {
  const committed = page.waitForResponse(
    (response) => new URL(response.url()).pathname === access(profile) && response.request().method() === "PUT",
  );
  await confirm(page).click();
  expect((await committed).status()).toBe(expected);
}

async function returnWithPasskey(page: Page) {
  await page.goto("/login?next=/settings");
  await page.getByRole("checkbox", { name: "Remember this browser for 14 days" }).check();
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(page).toHaveURL("/settings");
  const response = await page.request.get(permissions);
  expect(response.status()).toBe(200);
  return response.json();
}

async function promote(admin: Page, second: Page, name: string) {
  const { profile, version } = await joinWorkshop(admin, second, name, "/settings");
  await second.goto("about:blank");
  await admin.goto("/settings");
  await review(admin, name, "user", "admin");
  const before = await second.request.get(permissions);
  expect(await before.json()).toMatchObject({ profile, version, role: "user" });
  await save(admin, profile);
  await expectUnauthorized(second.request, [permissions]);
  await second.setViewportSize({ width: 390, height: 844 });
  expect(await returnWithPasskey(second)).toEqual({ profile, version: version + 1, role: "admin" });
  return profile;
}

async function restoreWithoutReply(page: Page, profile: string) {
  await review(page, "Marin", "suspended", "user");
  const writes: number[] = [];
  await page.route(`**${access(profile)}`, async (route) => {
    const response = await route.fetch();
    writes.push(response.status());
    await route.abort();
  });
  await confirm(page).click();
  const check = people(page).getByRole("button", { name: "Check People" });
  await expect(people(page).getByRole("alert")).toHaveAttribute("data-code", "access_unconfirmed");
  await expect(check).toBeVisible();
  await expect(confirm(page)).toHaveCount(0);
  await check.click();
  await expect(people(page).getByRole("button", { name: "Change access for Marin" })).toBeEnabled();
  expect(writes).toEqual([204]);
}

export async function checkGrantReview(admin: Page, second: Page, user: Page) {
  const { profile, version } = await joinWorkshop(admin, user, "Marin", "/settings");
  await user.goto("about:blank");
  await admin.goto("/settings");
  const { profile: owner } = await (await admin.request.get(permissions)).json();
  await review(admin, "Ada", "admin", "suspended");
  await save(admin, owner, 409);
  await expect(people(admin).getByRole("alert")).toHaveAttribute("data-code", "last_admin");
  await people(admin).getByRole("button", { name: "Back", exact: true }).click();

  const colleague = await promote(admin, second, "Drew");
  await review(second, "Marin", "user", "admin");
  await review(admin, "Marin", "user", "suspended");
  await save(admin, profile);
  await expectUnauthorized(user.request, [permissions]);
  await save(second, profile, 409);
  await expect(people(second).getByRole("alert")).toHaveAttribute("data-code", "stale_access");
  await people(second).getByRole("button", { name: "Back to People" }).click();
  await restoreWithoutReply(second, profile);

  // Restoration must not revive the earlier session or silently return all printers.
  await expectUnauthorized(user.request, [permissions]);
  expect(await returnWithPasskey(user)).toEqual({ profile, role: "user", version: version + 2, printer_ids: [] });
  await expect(people(user)).toHaveCount(0);
  const promoteSelf = await user.request.put(access(profile), {
    data: { role: "admin", suspended: false, version: version + 2 },
  });
  expect(promoteSelf.status()).toBe(403);
  await review(second, "Drew", "admin", "user");
  await save(second, colleague);
  await expectSignInForSettings(second);
}

export async function checkRevokedEditor(admin: Page, second: Page) {
  const profile = await promote(admin, second, "Nico");
  const invitation = await second.request.post("/api/people/invites");
  expect(invitation.status()).toBe(201);
  const { id } = await invitation.json();
  expect(typeof id).toBe("string");
  const { profile: owner } = await (await admin.request.get(permissions)).json();
  await review(second, "Ada", "admin", "user");
  // Hold the actual save until another Admin has revoked the editor's grant.
  await second.route(`**${access(owner)}`, async (route) => {
    await review(admin, "Nico", "admin", "user");
    await save(admin, profile);
    await route.continue();
  });
  await save(second, owner, 401);
  await expectSignInForSettings(second);
  const roster = await admin.request.get("/api/people");
  expect(roster.status()).toBe(200);
  const { invites } = await roster.json();
  expect(invites).not.toContainEqual(expect.objectContaining({ id }));
  expect(await (await admin.request.get(permissions)).json()).toMatchObject({ profile: owner, role: "admin" });
}
