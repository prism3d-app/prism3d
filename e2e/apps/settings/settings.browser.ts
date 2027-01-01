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

/** An Admin with a profile for both the People and Your sign-in visits. */
async function openAsAdmin(page: Page) {
  await page.route(/\/api\/people(?:\?scope=self)?$/, (route) =>
    route.fulfill({ json: { you: own.id, people: [own], invites: [] } }),
  );
  return openSettings(page, "admin");
}

test("Your sign-in is private, separate from the Admin's People roster", async ({ page }) => {
  await page.route("**/api/people", (route) =>
    route.fulfill({
      json: {
        you: own.id,
        people: [own, { ...own, id: "grace", name: "Grace", workshop_role: "user" }],
        invites: [],
      },
    }),
  );
  await page.route("**/api/people?scope=self", (route) =>
    route.fulfill({ json: { you: own.id, people: [own], invites: [] } }),
  );
  await page.route("**/api/session/hosted-links", (route) =>
    route.fulfill({ json: { links: [{ id: "link", provider: "github" }], fresh_local_proof: false } }),
  );
  const unexpected = await openSettings(page, "admin");
  const other = page.getByRole("article", { name: "Grace" });
  await expect(other).toBeVisible();
  await expect(page.getByRole("heading", { name: "Linked accounts" })).toHaveCount(0);
  const self = page.getByRole("article", { name: "Ada" });
  const signIn = self.getByRole("link", { name: "Your sign-in", exact: true });
  const remove = self.getByRole("button", { name: "Remove", exact: true });
  const textCenter = (node: Element) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const box = range.getBoundingClientRect();
    return box.top + box.height / 2;
  };
  expect(Math.abs((await signIn.evaluate(textCenter)) - (await remove.evaluate(textCenter)))).toBeLessThan(2);
  await signIn.click();
  const linked = self.getByRole("list", { name: "Linked accounts" });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(linked.getByRole("listitem", { name: "GitHub" })).toBeVisible();
    await expect(other).toHaveCount(0);
    await expect(linked.getByRole("button")).toHaveCount(0);
  }
  await page.locator(".settings-page-header").getByRole("link", { name: "General", exact: true }).click();
  await expect(other).toBeVisible();
  expect(unexpected).toEqual([]);
});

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
  await page.getByRole("link", { name: "Your sign-in", exact: true }).click();
  const people = page.getByRole("region", { name: "Ada · Your sign-in" });
  await people.getByRole("button", { name: "Help for Account recovery" }).press("Enter");
  await page.keyboard.press("Tab");
  const action = people.getByRole("button", { name: "Learn more" }).last();
  await expect(action).toBeFocused();
  await expect(action).toHaveCSS("outline-width", "2px");
  await expect(action).toHaveCSS("outline-offset", "2px");
  await expect(action).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tooltip")).toHaveCount(0);
});

test("a setting's ? is a superscript after its label and its description opens under it", async ({ page }) => {
  await openAsAdmin(page);
  await page.getByRole("link", { name: "Your sign-in", exact: true }).click();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const question = page.getByRole("button", { name: "Help for Account recovery" });
    const label = page.getByRole("button", { name: "Recovery code" });
    await question.evaluate((element) => element.scrollIntoView({ block: "center" }));
    // The page lays out again after the resize, so measure until it has settled.
    await expect(async () => {
      const mark = await question.boundingBox();
      const line = await label.boundingBox();
      if (!mark || !line) throw new Error("The Account recovery row was not laid out");
      expect(mark.width).toBe(14);
      expect(mark.height).toBe(14);
      // Raised above the label's middle, and on the label's own line, not in a column of its own.
      expect(mark.y).toBeGreaterThanOrEqual(line.y);
      expect(mark.y + mark.height / 2).toBeLessThan(line.y + line.height / 2);
      const gap = mark.x - (line.x + line.width);
      expect(gap).toBeGreaterThanOrEqual(0);
      expect(gap).toBeLessThan(8);
    }).toPass();
    const mark = await question.boundingBox();
    if (!mark) throw new Error("The Account recovery row was not laid out");
    // The target reaches 5px past the 14px circle on every side: 24px in all.
    const reached = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.getAttribute("aria-label"), [
      mark.x - 4.5,
      mark.y - 4.5,
    ] as const);
    expect(reached).toBe("Help for Account recovery");
    await question.click();
    const tip = page.getByRole("tooltip");
    await expect(tip).toBeInViewport({ ratio: 1 });
    const popover = await tip.locator("xpath=..").boundingBox();
    if (!popover) throw new Error("The description did not open");
    expect(popover.y).toBeGreaterThanOrEqual(mark.y + mark.height);
    expect(popover.y - (mark.y + mark.height)).toBeLessThan(16);
    if (width === 1280) {
      // Keep the popover under its trigger; flip to the other edge if it would overflow.
      const expectedLeft = mark.x + popover.width <= width ? mark.x : mark.x + mark.width - popover.width;
      expect(Math.abs(popover.x - expectedLeft)).toBeLessThan(2);
    }
    await page.keyboard.press("Escape");
    await expect(tip).toHaveCount(0);
  }
});

test("account help dismisses other popovers and can be closed without issuing a recovery code", async ({ page }) => {
  const unexpected = await openAsAdmin(page);
  await page.getByRole("link", { name: "Your sign-in", exact: true }).click();
  const recovery = page.getByRole("button", { name: "Help for Account recovery" });
  // Open an unrelated native popover to check mutual exclusion.
  const other = await page.evaluateHandle(() => {
    const panel = document.createElement("div");
    panel.popover = "auto";
    document.body.append(panel);
    panel.showPopover();
    return panel;
  });
  const tip = page.getByRole("tooltip");
  await recovery.evaluate((button: HTMLButtonElement) => button.click());
  await expect(tip).toBeInViewport({ ratio: 1 });
  await expect(tip).toHaveAttribute("id", (await recovery.getAttribute("aria-describedby")) ?? "");
  expect(await other.evaluate((panel) => panel.matches(":popover-open"))).toBe(false);
  await page.keyboard.press("Escape");
  await expect(tip).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await recovery.click();
  await expect(tip).toBeInViewport({ ratio: 1 });
  await page.getByRole("heading", { name: "Ada · Your sign-in" }).click();
  await expect(tip).toHaveCount(0);
  await expect(page.getByRole("status").locator("code")).toHaveCount(0);
  expect(unexpected).toEqual([]);
});

test("Settings keeps platform categories without contributors and never probes Storage as a User", async ({ page }) => {
  const unexpected = await openSettings(page);
  expect((await releaseManifest(page)).apps.map(({ id }) => id)).toEqual(["settings"]);
  const categories = page.getByRole("navigation", { name: "Settings categories" });
  await expect(categories.getByRole("link")).toHaveText(["General", "Storage"]);
  await expect(categories.getByRole("link", { name: "General" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("navigation", { name: "Main" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Sign-in", exact: true })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Your sign-in", exact: true })).toBeVisible();
  await categories.getByRole("link", { name: "Storage" }).press("Enter");
  const notice = page.locator("#storage").getByRole("status");
  await expect(notice).toHaveAttribute("data-state", "user");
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

test("an Admin can reload unavailable sign-in providers but cannot disable authentication", async ({ page }) => {
  const provider = { id: "sandbox", name: "Sandbox", protocol: "oidc" };
  let available = false;
  await page.route("**/api/identity-providers", (route) => {
    expect(route.request().method()).toBe("GET");
    return available ? route.fulfill({ json: [provider] }) : route.fulfill({ status: 503 });
  });
  const unexpected = await openSettings(page, "admin");
  const card = page.getByRole("region", { name: "Sign-in" });
  const switches = card.getByRole("switch", { includeHidden: true });
  await expect(card.getByRole("alert")).toHaveAttribute("data-code", "unread");
  await expect(switches).toHaveCount(0);
  available = true;
  await page.reload();
  await expect(card.getByRole("article", { name: provider.name })).toBeVisible();
  await expect(card.getByRole("alert")).toHaveCount(0);
  await expect(switches).toHaveCount(0);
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
