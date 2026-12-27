import { expect, type Page, test } from "@playwright/test";
import { releaseManifest } from "../../release-document";
import { openSettings } from "./fixture";

const own = {
  id: "fixture",
  name: "Ada",
  workshop_role: "admin",
  suspended: false,
  access_version: 1,
  printer_ids: null,
  sign_ins: [],
  passkeys: [],
};

/** An Admin with their own row, so People offers the Account recovery description. */
async function openAsAdmin(page: Page) {
  await page.route("**/api/people", (route) => route.fulfill({ json: { you: own.id, people: [own], invites: [] } }));
  return openSettings(page, "admin");
}

test("Learn more is a compact chip beside the card title, and keyboard-focusable in a phone popover", async ({
  page,
}) => {
  await openAsAdmin(page);
  const card = page.getByRole("region", { name: "Sign-in" });
  const more = card.getByRole("button", { name: "Learn more" });
  await expect(more).toHaveCSS("text-decoration-line", "none");
  await expect(more).toHaveCSS("border-radius", "999px");
  await expect(more).toHaveCSS("font-size", "12px");
  await expect(more).toHaveCSS("padding", "2px 8px");
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    // The page lays out again after the resize, so measure until it has settled.
    await expect(async () => {
      const title = await card.getByRole("heading", { name: "Sign-in" }).boundingBox();
      const chip = await more.boundingBox();
      if (!title || !chip) throw new Error("The Sign-in card was not laid out");
      // The chip shares the title's row instead of taking one below the description.
      expect(chip.x).toBeGreaterThan(title.x + title.width);
      expect(chip.y + chip.height / 2).toBeGreaterThan(title.y);
      expect(chip.y + chip.height / 2).toBeLessThan(title.y + title.height);
    }).toPass();
  }
  await card.getByRole("button", { name: "Help for Require sign-in" }).press("Enter");
  await page.keyboard.press("Tab");
  await expect(more.last()).toBeFocused();
  await expect(more.last()).toHaveCSS("outline-width", "2px");
  await expect(more.last()).toHaveCSS("outline-offset", "2px");
  await expect(more.last()).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tooltip")).toHaveCount(0);
});

test("a setting's ? is a superscript after its label and its description opens under it", async ({ page }) => {
  await openAsAdmin(page);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const question = page.getByRole("button", { name: "Help for Require sign-in" });
    const label = question.locator("xpath=ancestor::p[1]");
    // The page lays out again after the resize, so measure until it has settled.
    await expect(async () => {
      const mark = await question.boundingBox();
      const line = await label.boundingBox();
      if (!mark || !line) throw new Error("The Require sign-in row was not laid out");
      expect(mark.width).toBe(14);
      expect(mark.height).toBe(14);
      // Raised above the label's middle, and on the label's own line, not in a column of its own.
      expect(mark.y + mark.height / 2).toBeLessThan(line.y + line.height / 2);
      expect(mark.x + mark.width).toBeLessThanOrEqual(line.x + line.width);
      expect(mark.x - line.x).toBeLessThan(140);
    }).toPass();
    const mark = await question.boundingBox();
    if (!mark) throw new Error("The Require sign-in row was not laid out");
    // The target reaches 5px past the 14px circle on every side: 24px in all.
    const reached = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.getAttribute("aria-label"), [
      mark.x - 4.5,
      mark.y - 4.5,
    ] as const);
    expect(reached).toBe("Help for Require sign-in");
    await question.click();
    const tip = page.getByRole("tooltip");
    await expect(tip).toBeInViewport({ ratio: 1 });
    const popover = await tip.locator("xpath=..").boundingBox();
    if (!popover) throw new Error("The description did not open");
    expect(popover.y).toBeGreaterThanOrEqual(mark.y + mark.height);
    expect(popover.y - (mark.y + mark.height)).toBeLessThan(16);
    if (width === 1280) expect(Math.abs(popover.x - mark.x)).toBeLessThan(2);
    await page.keyboard.press("Escape");
    await expect(tip).toHaveCount(0);
  }
});

test("description popovers are mutually exclusive and dismiss without operating a setting", async ({ page }) => {
  const unexpected = await openAsAdmin(page);
  const recovery = page.getByRole("button", { name: "Help for Account recovery" });
  const signIn = page.getByRole("button", { name: "Help for Require sign-in" });
  await expect(page.getByRole("button", { name: "Set up HTTPS" })).toHaveCount(0);
  const tip = page.getByRole("tooltip");
  await recovery.press("Enter");
  await expect(tip).toBeInViewport({ ratio: 1 });
  await expect(tip).toHaveAttribute("id", (await recovery.getAttribute("aria-describedby")) ?? "");
  await signIn.click();
  await expect(tip).toHaveCount(1);
  await expect(tip).toHaveAttribute("id", (await signIn.getAttribute("aria-describedby")) ?? "");
  await page.keyboard.press("Escape");
  await expect(tip).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await recovery.click();
  await expect(tip).toBeInViewport({ ratio: 1 });
  await page.getByRole("heading", { name: "People" }).click();
  await expect(tip).toHaveCount(0);
  await expect(page.getByRole("switch", { name: "Require sign-in" })).toBeChecked();
  expect(unexpected).toEqual([]);
});

test("Settings keeps platform categories without contributors and never probes Storage as a Member", async ({
  page,
}) => {
  const unexpected = await openSettings(page);
  expect((await releaseManifest(page)).apps.map(({ id }) => id)).toEqual(["settings"]);
  const categories = page.getByRole("navigation", { name: "Settings categories" });
  await expect(categories.getByRole("link")).toHaveText(["General", "Storage"]);
  await expect(categories.getByRole("link", { name: "General" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("navigation", { name: "Main" })).toHaveCount(0);
  await expect(page.getByRole("switch", { name: "Require sign-in" })).toHaveCount(0);
  await categories.getByRole("link", { name: "Storage" }).press("Enter");
  const notice = page.locator("#storage").getByRole("status");
  await expect(notice).toHaveAttribute("data-state", "member");
  await expect(notice).toBeVisible();
  await expect(page.getByRole("button", { name: "Check all" })).toHaveCount(0);
  expect(unexpected).toEqual([]);
});

test("Settings has no theme or Sign out: the shell's sidebar owns both", async ({ page }) => {
  const unexpected = await openSettings(page);
  await expect(page.getByRole("heading", { name: "Release updates" })).toBeVisible();
  await expect(page.getByRole("radiogroup", { name: "Theme" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Appearance" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
  expect(unexpected).toEqual([]);
});

test("a refused sign-in policy write keeps the current switch state and retry survives reload", async ({ page }) => {
  let required = false;
  let acceptWrite = false;
  await page.route("**/api/sign-in-policy", async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { required } });
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual({ required: true });
    if (!acceptWrite) return route.fulfill({ status: 503, json: { code: "unavailable" } });
    required = true;
    return route.fulfill({ status: 204 });
  });
  const unexpected = await openSettings(page, "admin");
  const toggle = page.getByRole("switch", { name: "Require sign-in" });
  const refused = page.getByRole("alert").and(page.locator('[data-code="failed"]'));
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(refused).toBeVisible();
  await expect(toggle).not.toBeChecked();
  acceptWrite = true;
  await toggle.click();
  await expect(refused).toHaveCount(0);
  await expect(toggle).toBeChecked();
  await page.reload();
  await expect(toggle).toBeChecked();
  expect(unexpected).toEqual([]);
});

test("a provider removal in progress stays open through Escape and a click outside", async ({ page }) => {
  const anthropic = {
    id: "8f0c7c56-0f47-4c3a-9f61-3a3f7f4fd001",
    kind: "anthropic",
    address: null,
    confirmed_host: null,
    has_key: true,
    shared: false,
    updated_at: "2026-12-19T10:00:00Z",
  };
  // No provider is contacted: the list and the removal are answered here.
  let providers = [anthropic];
  await page.route("**/api/ai/providers", (route) => {
    expect(route.request().method()).toBe("GET");
    return route.fulfill({ json: { providers, keeps_keys: true } });
  });
  let finish = () => {};
  const removing = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const removals: string[] = [];
  await page.route(`**/api/ai/providers/${anthropic.id}`, async (route) => {
    removals.push(route.request().method());
    await removing;
    providers = [];
    await route.fulfill({ status: 204 });
  });
  const unexpected = await openSettings(page, "admin", "invoice-ai");
  await page.getByRole("button", { name: /^Anthropic/ }).click();
  await page.getByRole("button", { name: "Remove provider" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Remove Anthropic?" });
  await dialog.getByRole("button", { name: "Remove provider" }).click();
  await expect(dialog.getByRole("button", { name: "Removing…" })).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await page.mouse.click(5, 5);
  await expect(dialog).toBeVisible();

  finish();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(/No AI provider is connected/)).toBeVisible();
  expect(removals).toEqual(["DELETE"]);
  expect(unexpected).toEqual([]);
});
