import { expect, type Page, test } from "@playwright/test";
import { userSession } from "../session";
import { currentBrowser as current, openSettings } from "./fixture";

const other = { ...current, id: "20000000-0000-4000-8000-000000000002", created_at: "2026-12-20T10:00:00Z" };
const shared = { ...current, id: "30000000-0000-4000-8000-000000000003", label: "Workshop key", mode: "shared" };
const address = "/settings?view=signed-in-browsers";

async function openProfile(page: Page, mode = "personal") {
  const profile = {
    id: "fixture",
    name: "Ada",
    workshop_role: "user",
    suspended: false,
    access_version: 1,
    printer_ids: null,
    sign_ins: [],
    passkeys: [{ id: "key", label: current.label, created_at: current.created_at, last_used_at: null }],
  };
  await userSession(page, profile.id, mode);
  await page.route("**/api/people?scope=self", (route) =>
    route.fulfill({ json: { you: profile.id, people: [profile], invites: [] } }),
  );
  const unexpected = await openSettings(page);
  await page.getByRole("link", { name: "Manage your sign-in" }).press("Enter");
  return unexpected;
}

test("Your sign-in opens a bookmarkable list and links back to the owner's passkeys", async ({ page }) => {
  await page.route("**/api/session/browsers", (route) => route.fulfill({ json: { current, others: [other, shared] } }));
  const unexpected = await openProfile(page);
  const entry = page.getByRole("link", { name: /2 other browsers/ });
  await expect(entry).toHaveAttribute("href", address);
  await entry.press("Enter");
  const card = page.getByRole("region", { name: "Signed-in browsers" });
  await expect(card).toBeFocused();
  await expect(page.getByRole("link", { name: "General", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("link", { name: "Your sign-in" })).toHaveAttribute("href", "/settings?view=your-sign-in");
  await page.reload();
  await expect(card).toBeFocused();
  await expect(card.getByRole("listitem")).toHaveCount(3);
  await page.getByRole("link", { name: "Go to passkeys" }).click();
  const keys = page.getByRole("list", { name: "Ada's passkeys" });
  await expect(keys).toBeFocused();
  await expect(keys.getByRole("listitem", { name: current.label })).toBeVisible();
  await page.goBack();
  await expect(card).toBeFocused();
  await page.getByRole("link", { name: "Your sign-in" }).click();
  await expect(page.getByRole("region", { name: "Ada · Your sign-in" })).toBeFocused();
  expect(unexpected).toEqual([]);
});

for (const width of [1356, 390]) {
  test(`signing out one synced browser keeps focus, this browser and the other rows at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    let others = [other, shared];
    await page.route("**/api/session/browsers", (route) => route.fulfill({ json: { current, others } }));
    await page.route("**/api/session/browsers/revoke", (route) => {
      expect(route.request().postDataJSON()).toEqual({ current: current.id, scope: "one", id: other.id });
      others = [shared];
      return route.fulfill({ status: 204 });
    });
    const unexpected = await openProfile(page);
    const entry = page.getByRole("link", { name: /This browser/ });
    await entry.focus();
    await expect(entry).toHaveCSS("outline-width", "2px");
    await entry.press("Enter");
    const card = page.getByRole("region", { name: "Signed-in browsers" });
    const advice = page.getByRole("link", { name: "Go to passkeys" });
    const list = await card.boundingBox();
    const link = await advice.boundingBox();
    if (!list || !link) throw new Error("Browser list and passkey advice were not laid out");
    if (width === 390) expect(link.y).toBeGreaterThan(list.y + list.height);
    else expect(link.x).toBeGreaterThan(list.x + list.width);
    const row = card.getByRole("listitem", { name: other.label });
    const action = row.getByRole("button", { name: "Sign out" });
    await action.press("Enter");
    const dialog = page.getByRole("alertdialog");
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await expect(dialog.getByRole("time")).toHaveAttribute("datetime", other.created_at);
    await expect(dialog.getByRole("note")).toHaveAttribute("data-consequence", "keep-passkeys");
    await expect(dialog.getByRole("note")).toBeVisible();
    await expect(dialog).not.toHaveAccessibleDescription("");
    await page.keyboard.press("Escape");
    await expect(action).toBeFocused();
    await page.keyboard.press("Enter");
    const confirm = dialog.getByRole("button", { name: "Sign out that browser" });
    await expect(confirm).toBeInViewport({ ratio: 1 });
    await confirm.click();
    await expect(card.getByRole("status")).toHaveAttribute("data-code", "signed_out_one");
    await expect(card).toBeFocused();
    await expect(row).toHaveCount(0);
    await expect(card.getByRole("listitem", { name: "This browser" })).toBeVisible();
    await expect(card.getByRole("listitem", { name: shared.label })).toBeVisible();
    expect(unexpected).toEqual([]);
  });
}

test("an outdated all-browsers review closes and restores focus before a new confirmation", async ({ page }) => {
  let others = [other, shared];
  const sent: unknown[] = [];
  await page.route("**/api/session/browsers", (route) => route.fulfill({ json: { current, others } }));
  await page.route("**/api/session/browsers/revoke", (route) => {
    sent.push(route.request().postDataJSON());
    others = sent.length === 1 ? [other] : [];
    return sent.length === 1
      ? route.fulfill({ status: 409, json: { code: "browser_list_changed" } })
      : route.fulfill({ status: 204 });
  });
  const unexpected = await openProfile(page);
  await page.getByRole("link", { name: /2 other browsers/ }).click();
  const card = page.getByRole("region", { name: "Signed-in browsers" });
  const all = card.getByRole("button", { name: "Sign out of all other browsers" });
  await all.click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByRole("note")).toHaveAttribute("data-consequence", "keep-passkeys");
  const confirm = dialog.getByRole("button", { name: "Sign out other browsers" });
  await confirm.click();
  await expect(card.getByRole("alert")).toHaveAttribute("data-code", "changed");
  await expect(card).toBeFocused();
  await expect(card.getByRole("listitem")).toHaveCount(2);
  expect(sent).toEqual([{ scope: "all", current: current.id, ids: [other.id, shared.id] }]);
  await all.click();
  await confirm.click();
  await expect(card.getByRole("status")).toHaveAttribute("data-code", "signed_out_all");
  await expect(card.getByRole("listitem", { name: "This browser" })).toBeVisible();
  await expect(card.getByRole("button")).toHaveCount(0);
  expect(unexpected).toEqual([]);
});

test("a shared visit sees only this browser, including on a direct bookmark", async ({ page }) => {
  await page.route("**/api/session/browsers", (route) =>
    route.fulfill({ json: { current: { ...current, mode: "shared" }, others: [] } }),
  );
  const unexpected = await openProfile(page, "shared");
  const summary = page.getByRole("region", { name: "This browser" });
  await expect(summary.getByRole("time")).toHaveCount(2);
  await expect(summary.getByRole("link")).toHaveCount(0);
  await page.goto(address);
  const card = page.getByRole("region", { name: "Signed-in browsers" });
  await expect(card.getByRole("listitem", { name: "This browser" })).toBeVisible();
  await expect(page.getByRole("button")).toHaveCount(0);
  expect(unexpected).toEqual([]);
});
