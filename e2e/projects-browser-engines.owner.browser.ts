import { expect, type Page } from "@playwright/test";
import { ownerRows, slicer } from "./owner-database";
import { joinWorkshop } from "./owner-passkey";
import { ownerSandbox, restrictToOwner, test } from "./owner-session";
import { expectLogin, expectUnauthorized, holdsPasskeys, submitWithCode } from "./sign-in";
import { checkBrowserEngines } from "./slicer-browser-engines";
import { checkPinnedRecovery } from "./slicer-pinned-recovery";
import { checkMissingNozzle, checkProfileDefaults } from "./slicer-profile-defaults";

const path = "/api/slicer/browser-engines";
const editor = "/workspace/slicer";

test("stock Workspace keeps offline print settings through editable 3MF reopen and reset", ({ page }) =>
  checkProfileDefaults(page));

test("stock Workspace withholds offline print settings until a nozzle is chosen", ({ page }) =>
  checkMissingNozzle(page));

test("Workspace loads only explicitly selected browser engines from the installed Slicer", ({ page }) =>
  checkBrowserEngines(page));

test("Workspace restores pinned browser engines and independent edits from an editable Library 3MF", ({ page }) =>
  checkPinnedRecovery(page));

async function read(page: Page) {
  const response = await page.request.get(path);
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toBe("private, no-store");
  const value: unknown = await response.json();
  if (!value || typeof value !== "object" || !("revision" in value) || typeof value.revision !== "string") {
    throw new Error("Missing browser engine revision");
  }
  return value;
}

async function addDevice(first: Page, second: Page) {
  const response = await first.request.post("/api/people/device-code");
  expect(response.status()).toBe(201);
  const code: unknown = (await response.json()).code;
  if (typeof code !== "string") throw new Error("Missing device code");
  await expectLogin(second, editor);
  await holdsPasskeys(second);
  await second.getByText("Adding a device?").click();
  await submitWithCode(second.getByRole("button", { name: "Add a passkey" }), code);
  await expect(second).toHaveURL(editor);
}

test("browser engines follow a profile to a second device but not another person", async ({ page: admin, browser }) => {
  const options = { baseURL: ownerSandbox().baseURL, storageState: { cookies: [], origins: [] } };
  const first = await browser.newPage(options);
  const second = await browser.newPage(options);
  try {
    await restrictToOwner(first.context());
    await restrictToOwner(second.context());
    await expectUnauthorized(second.request, [path]);
    const { profile } = await joinWorkshop(admin, first, "Finch Vale", editor);
    const initial = await read(first);
    expect(initial).toMatchObject({ profile_scope: profile, enabled: [] });
    const enabled = ["sample.one", "sample.two"];
    const saved = await first.request.put(path, { data: { ...initial, enabled } });
    expect(saved.status()).toBe(200);
    await addDevice(first, second);
    const current = await read(second);
    expect(current).toEqual(await saved.json());
    expect(current).toMatchObject({ profile_scope: profile, enabled });
    expect(
      ownerRows(slicer, (uuid) => `select ${uuid("owner")} as profile, enabled from slice_browser_engines`),
    ).toContainEqual({ profile: profile.replaceAll("-", ""), enabled: JSON.stringify(enabled) });
    expect((await admin.request.put(path, { data: { ...current, enabled: [] } })).status()).toBe(412);
    expect((await second.request.put(path, { data: { ...current, enabled: [] } })).status()).toBe(200);
    expect((await first.request.put(path, { data: current })).status()).toBe(412);
    expect(await read(first)).toMatchObject({ profile_scope: profile, enabled: [] });
  } finally {
    await first.close();
    await second.close();
  }
});
