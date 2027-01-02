import { expect, type Locator, type Page, test } from "@playwright/test";
import { printerFixture, snapmakerU1 } from "./printer-fixture";
import { samePage } from "./same-page";
import { destinations, expandGroup, groupButton, groupLink, workspaceButton } from "./shell-navigation";
import { signIn } from "./sign-in";

async function longFleet(page: Page) {
  const printers = Array.from({ length: 24 }, (_, index) =>
    printerFixture({
      id: String(index),
      name: `Printer ${String(index + 1).padStart(2, "0")}`,
      model: snapmakerU1,
      status: "connected",
      job_state: index < 12 ? "printing" : "standby",
    }),
  );
  await page.route("**/api/printers", (route) => route.fulfill({ json: printers }));
  await page.route("**/api/printers/events", (route) => route.abort());
  await signIn(page);
  await expect(page.getByRole("article")).toHaveCount(24);
}

async function bounds(locator: Locator) {
  const rect = await locator.boundingBox();
  if (!rect) throw new Error("Expected a visible control");
  return rect;
}

test("a verified grant change reloads the page and discards the previous editor", async ({ page }) => {
  await signIn(page);
  await page.getByRole("button", { name: "Add printer" }).first().click();
  await page.getByLabel("Printer name").fill("Private draft");
  const access = await (await page.request.get("/api/session/permissions")).json();
  await page.route("**/api/session/permissions", (route) =>
    route.fulfill({ json: { ...access, version: access.version + 1 } }),
  );
  const reloaded = page.waitForEvent("framenavigated", (frame) => frame === page.mainFrame());
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await reloaded;
  await expect(page.getByRole("heading", { name: "Printers", exact: true })).toBeVisible();
  await expect(page.getByLabel("Printer name")).toHaveCount(0);
});

test("a failed access check keeps the sidebar, hides the workshop, and Retry returns to the same page", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await signIn(page);
  const permissions = "**/api/session/permissions";
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(permissions, async (route) => {
    await held;
    await route.fulfill({ status: 503 });
  });
  await page.goto("/settings");
  const main = page.getByRole("main");
  const sidebar = page.getByRole("complementary");
  const checking = main.getByRole("status").filter({ hasText: "Checking workshop access…" });
  const checkingRow = await bounds(checking);
  release();
  const failure = main.getByRole("alert");
  const retry = failure.getByRole("button", { name: "Retry" });
  await expect(retry).toBeVisible();
  // The message stays where it was, on one row with Retry.
  expect(await bounds(failure)).toEqual(checkingRow);
  expect(checkingRow.height).toBe(40);
  expect((await bounds(retry)).height).toBe(40);
  await expect(sidebar.getByRole("link")).toHaveCount(1);
  await expect(sidebar.getByRole("link", { name: "Prism3D on GitHub" })).toBeVisible();
  await expect(sidebar.getByRole("button", { name: "Sign out" })).toHaveCount(0);
  await expect(sidebar.getByRole("radiogroup", { name: "Theme" })).toBeVisible();
  await sidebar.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(sidebar.getByRole("button", { name: "Expand sidebar" })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(retry).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "Menu", exact: true })).toHaveCount(0);
  await page.unroute(permissions);
  await retry.click();
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
  await expect(failure).toHaveCount(0);
  await expect(page).toHaveURL("/settings");
});

test("sections and links open in the same page, and Back returns to where each one was", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await longFleet(page);
  const same = samePage(page);
  const sidebar = page.getByRole("complementary");
  const spools = await groupLink(sidebar, "Filament", "My spools");
  await spools.evaluate((link) => link.focus({ preventScroll: true }));
  await page.evaluate(async () => {
    await document.fonts.ready;
    window.scrollTo(0, 900);
  });
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(900);
  for (const [name, group] of [
    ["My spools", "Filament"],
    ["Library", "Workspace"],
    ["Discover", "Workspace"],
    ["Print queue", "Printers"],
    ["Settings", null],
    ["Help", null],
  ] as const) {
    if (group) await expandGroup(sidebar, group);
    const link = sidebar.getByRole("link", { name, exact: true });
    await link.evaluate((target) => target.focus({ preventScroll: true }));
    await page.keyboard.press("Enter");
    await expect(link).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("main")).toBeFocused();
    await expect(page).toHaveTitle(`${name} · Prism3D`);
    await expect(page.getByRole("main").getByRole("heading").first()).toBeVisible();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  }
  await page.getByRole("main").getByRole("link", { name: "Find your way around Prism3D" }).click();
  await expect(page).toHaveURL("/help/help/workshop");
  await expect(page.getByRole("heading", { level: 1, name: "Find your way around Prism3D" })).toBeVisible();

  for (const path of ["/help", "/settings", "/printers/queue", "/workspace/discover", "/workspace/library"]) {
    await page.goBack();
    await expect(page).toHaveURL(path);
  }
  await expect(sidebar.getByRole("link", { name: "Library" })).toHaveAttribute("aria-current", "page");
  await page.goBack();
  await expect(page).toHaveURL(/\/filament\/spools/);
  await page.goBack();
  await expect(page.getByRole("article")).toHaveCount(24);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(900);
  await page.goForward();
  await expect(sidebar.getByRole("link", { name: "My spools", exact: true })).toHaveAttribute("aria-current", "page");
  same();

  await page.reload();
  await expect(page).toHaveURL(/\/filament\/spools/);
  await expect(sidebar.getByRole("link", { name: "My spools", exact: true })).toHaveAttribute("aria-current", "page");
});

test("the sidebar stays put and can reclaim width without changing the fleet", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await longFleet(page);
  const writes: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/printers") && request.method() !== "GET") {
      writes.push(request.url());
    }
  });
  await page.getByRole("button", { name: "Printing: 12" }).click();
  const nav = page.getByRole("navigation", { name: "Main" });
  const printers = groupButton(nav, "Printers");
  const sidebar = page.getByRole("complementary");
  const logo = sidebar.locator(".sidebar-mark");
  const logoTop = (await bounds(logo)).y;
  const expandedX = (await bounds(page.getByRole("main"))).x;
  const before = await bounds(printers);
  const scroll = await page.evaluate(() => {
    window.scrollTo(0, 350);
    return window.scrollY;
  });
  expect(scroll).toBeGreaterThan(0);
  expect(Math.abs((await bounds(printers)).y - before.y)).toBeLessThan(1);

  const collapse = page.getByRole("button", { name: "Collapse sidebar" });
  const toggleTop = (await bounds(collapse)).y;
  expect(720 - toggleTop).toBeLessThan(72);
  // The expanded rail spells the control out and needs no tooltip for it.
  await expect(collapse.getByText("Collapse sidebar", { exact: true })).toBeVisible();
  await expect(collapse.getByRole("tooltip")).toHaveCount(0);
  const github = sidebar.getByRole("link", { name: "Prism3D on GitHub" });
  await expect(github).toHaveAttribute("href", "https://github.com/prism3d-app/prism3d");
  expect((await bounds(github)).y).toBeLessThan(toggleTop);
  await github.hover();
  const help = sidebar.getByRole("tooltip", { name: "Prism3D on GitHub" });
  await expect(help).toBeInViewport({ ratio: 1 });
  await collapse.hover();
  await expect(help).toBeHidden();
  await collapse.press("Enter");
  const expand = page.getByRole("button", { name: "Expand sidebar" });
  await expect(expand).toBeFocused();
  await expect(github).toBeHidden();
  expect((await bounds(expand)).y).toBe(toggleTop);
  expect((await bounds(logo)).y).toBe(logoTop);
  expect(await page.evaluate(() => window.scrollY)).toBe(scroll);
  expect((await bounds(page.getByRole("main"))).x).toBeLessThan(expandedX);
  await expect(page.getByRole("button", { name: "Printing: 12" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("article")).toHaveCount(12);
  await expect(printers).toHaveAttribute("data-current-group", "");

  await printers.focus();
  await expect(printers).toBeFocused();
  await expect(printers).toHaveCSS("outline-style", "solid");
  const label = nav.getByRole("tooltip", { name: "Printers" });
  await expect(label).toBeInViewport({ ratio: 1 });
  // Position alone would not catch a tooltip clipped by the sidebar's scroll container.
  expect(
    await label.evaluate((node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }),
  ).toBe(true);
  await page.keyboard.press("Escape");
  await expect(label).toBeHidden();
  const filament = groupButton(nav, "Filament");
  await filament.focus();
  await expect(nav.getByRole("tooltip", { name: "Filament" })).toBeVisible();
  expect(writes).toEqual([]);
});

test("moving between groups keeps their rows still, and leaving them closes every hover preview", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page);
  const nav = page.getByRole("navigation", { name: "Main" });
  const [printers, filament, workspace] = [
    groupButton(nav, "Printers"),
    groupButton(nav, "Filament"),
    workspaceButton(nav),
  ];
  await expect(printers).toHaveAttribute("aria-expanded", "true");
  await filament.hover();
  await expect(nav.getByRole("link", { name: "My spools", exact: true })).toBeVisible();
  const top = (await bounds(workspace)).y;
  await workspace.hover();
  await expect(nav.getByRole("link", { name: "Library", exact: true })).toBeVisible();
  await expect(filament).toHaveAttribute("aria-expanded", "true");
  expect((await bounds(workspace)).y).toBe(top);
  await page.getByRole("main").getByRole("heading", { name: "Printers", exact: true }).hover();
  await expect(filament).toHaveAttribute("aria-expanded", "false");
  await expect(workspace).toHaveAttribute("aria-expanded", "false");
  await expect(printers).toHaveAttribute("aria-expanded", "true");
});

test("a short window can reach every rail link, and the rail survives reload and app navigation", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 210 });
  await page.emulateMedia({ colorScheme: "dark" });
  await signIn(page);
  const nav = page.getByRole("navigation", { name: "Main" });
  const logo = page.getByRole("complementary").locator(".sidebar-mark");
  const expand = page.getByRole("button", { name: "Expand sidebar" });
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await page.reload();
  await expect(expand).toBeVisible();
  await expect(nav).toHaveCSS("color-scheme", "dark");
  const toggleTop = (await bounds(expand)).y;
  const logoTop = (await bounds(logo)).y;
  expect(210 - toggleTop).toBeLessThan(72);
  const workspace = workspaceButton(nav);
  const library = nav.getByRole("link", { name: "Library", exact: true });
  const discover = nav.getByRole("link", { name: "Discover", exact: true });
  await workspace.hover();
  await expect(library).toBeInViewport({ ratio: 1 });
  await expect(discover).toBeInViewport({ ratio: 1 });
  await page.getByRole("main").getByRole("heading", { name: "Printers", exact: true }).hover();
  await expect(workspace).toHaveAttribute("aria-expanded", "false");
  await groupButton(nav, "Printers").focus();
  for (const name of ["Filament", "Workspace"] as const) {
    await page.keyboard.press("Tab");
    const link = groupButton(nav, name);
    await expect(link).toBeFocused();
    await expect(link).toBeInViewport({ ratio: 1 });
    if (name === "Workspace") {
      await expect(workspace).toHaveAttribute("aria-expanded", "false");
      continue;
    }
    const tip = nav.getByRole("tooltip", { name });
    await expect(tip).toBeInViewport({ ratio: 1 });
    const control = await bounds(link);
    await expect
      .poll(async () => {
        const label = await bounds(tip);
        return Math.abs(label.y + label.height / 2 - (control.y + control.height / 2));
      })
      .toBeLessThan(1);
  }
  await page.keyboard.press("Tab");
  await expect(expand).toBeFocused();
  const label = page.getByRole("tooltip", { name: "Expand sidebar" });
  await expect(label).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(label).toBeHidden();
  await expect(expand).toBeFocused();
  expect((await bounds(expand)).y).toBe(toggleTop);
  expect((await bounds(logo)).y).toBe(logoTop);
  await page.keyboard.press("Shift+Tab");
  await expect(workspace).toBeFocused();
  await expect(page.getByRole("link", { name: /^(Automations|Settings)$/ })).toHaveCount(0);
  await workspace.press("Enter");
  await expect(workspace).toHaveAttribute("aria-expanded", "true");
  for (const link of [library, discover]) {
    await page.keyboard.press("Tab");
    await expect(link).toBeFocused();
    await expect(link).toBeInViewport({ ratio: 1 });
  }
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/workspace/discover");
  await expect(expand).toBeVisible();
  await page.reload();
  await expect(workspace).toHaveAttribute("aria-expanded", "false");
  await expand.click();
  await expect(discover).toHaveAttribute("aria-current", "page");
  await page.reload();
  await expect(page.getByRole("button", { name: "Collapse sidebar" })).toBeVisible();
});

test("desktop Help and About use the inactive sidebar color until selected or opened", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await signIn(page);
  const sidebar = page.getByRole("complementary");
  const about = sidebar.getByRole("button", { name: "About Prism3D" });
  const help = sidebar.getByRole("link", { name: "Help", exact: true });
  const settings = sidebar.getByRole("link", { name: "Settings" });
  const printers = sidebar.getByRole("link", { name: "All printers", exact: true, includeHidden: true });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(sidebar).toHaveCSS("color-scheme", colorScheme);
    await expect(printers).toHaveAttribute("aria-current", "page");
    const idle = await settings.evaluate((node) => getComputedStyle(node).color);
    const active = await printers.evaluate((node) => getComputedStyle(node).color);
    expect(active).not.toBe(idle);
    await expect(help).toHaveCSS("color", idle);
    await expect(help).toHaveCSS("font-weight", await settings.evaluate((node) => getComputedStyle(node).fontWeight));
    await expect(about).toHaveCSS("color", idle);
    await about.press("Enter");
    await expect(about).toHaveCSS("color", active);
    await expect(about.locator("svg")).toHaveCSS("color", active);
    await about.press("Escape");
    await expect(about).toHaveCSS("color", idle);
    await help.press("Enter");
    await expect(help).toHaveAttribute("aria-current", "page");
    await expect(help).toHaveCSS("color", active);
    await expect(help.locator("svg")).toHaveCSS("color", active);
    await expect(printers).toHaveCSS("color", idle);
    await (await groupLink(sidebar, "Printers", "All printers")).press("Enter");
  }
});

test("desktop Help sits between About and Settings and expanding the rail restores the selection", async ({ page }) => {
  // Tall enough for the open Printers group and everything under it without scrolling the panel.
  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page);
  const sidebar = page.getByRole("complementary");
  const nav = sidebar.getByRole("navigation", { name: "Main" });
  const about = sidebar.getByRole("button", { name: "About Prism3D" });
  const settings = sidebar.getByRole("link", { name: "Settings" });
  const collapse = sidebar.getByRole("button", { name: "Collapse sidebar" });
  const expand = sidebar.getByRole("button", { name: "Expand sidebar" });
  await expect
    .poll(() => destinations(nav))
    .toEqual(["/", "/printers/queue", "/printers/maintenance", "/printers/parts", "/printers/timelapses"]);
  const help = sidebar.getByRole("link", { name: "Help", exact: true });
  await expect(help).toHaveAttribute("href", "/help");
  const aboutRow = await bounds(about);
  const helpRow = await bounds(help);
  expect(aboutRow.height).toBe(44);
  expect(helpRow.height).toBe(40);
  expect(helpRow.y - (aboutRow.y + aboutRow.height)).toBe(2);
  expect(helpRow.y).toBeLessThan((await bounds(settings)).y);
  // Sign out and the theme follow Settings, above the width button.
  const signOut = sidebar.getByRole("button", { name: "Sign out" });
  const theme = sidebar.getByRole("radiogroup", { name: "Theme" });
  expect((await bounds(settings)).y).toBeLessThan((await bounds(signOut)).y);
  expect((await bounds(signOut)).y).toBeLessThan((await bounds(theme)).y);
  expect((await bounds(theme)).y).toBeLessThan((await bounds(collapse)).y);
  await expect(settings).toHaveCSS("min-height", "44px");
  await expect(signOut).toHaveCSS("min-height", "44px");
  // Sign out is a row like Settings, not a card of its own.
  const [settingsRow, signOutRow] = [await bounds(settings), await bounds(signOut)];
  expect(signOutRow.x).toBe(settingsRow.x);
  expect(signOutRow.width).toBe(settingsRow.width);
  expect(signOutRow.height).toBe(settingsRow.height);

  await settings.click();
  await expect(settings).toHaveAttribute("aria-current", "page");
  await collapse.press("Enter");
  await expect(expand).toBeFocused();
  await expect(settings).toHaveCount(0);
  await expect(help).toHaveCount(0);
  await expect(signOut).toHaveCount(0);
  await expect(theme).toHaveCount(0);
  await expect(nav.locator('[aria-current="page"]')).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expand.press("Enter");
  await expect(settings).toHaveAttribute("aria-current", "page");
});

async function expectOutlineBolt(scope: Locator) {
  const bolt = scope.getByRole("link", { name: "Automations", exact: true }).locator("svg path");
  const gear = scope.getByRole("link", { name: "Settings", exact: true }).locator("svg path");
  await expect(bolt).toHaveCSS("fill", "none");
  await expect(bolt).toHaveCSS("stroke", await gear.evaluate((path) => getComputedStyle(path).stroke));
  await expect(bolt).toHaveCSS("stroke-width", "1.5px");
}

async function expectThemeRow(theme: Locator) {
  await expect(theme.getByRole("radio")).toHaveCount(3);
  const row = await bounds(theme.locator("xpath=.."));
  expect(row.height).toBe(32);
  expect(await bounds(theme)).toEqual({ x: row.x + 8, y: row.y + 2, width: 116, height: 28 });
  for (const [index, name] of ["Light", "Dark", "System"].entries()) {
    const segment = theme.getByRole("radio", { name, exact: true }).locator("xpath=..");
    expect(await bounds(segment)).toEqual({ x: row.x + 10 + index * 38, y: row.y + 4, width: 36, height: 24 });
    await expect(segment.locator("svg")).toHaveCSS("width", "16px");
  }
}

test("the sidebar shows the name of each theme icon on hover and keyboard focus", async ({ page }) => {
  await signIn(page);
  const sidebar = page.getByRole("complementary");
  const theme = sidebar.getByRole("radiogroup", { name: "Theme" });
  await expectThemeRow(theme);
  await expect(theme.getByRole("tooltip")).toHaveCount(0);
  const signOut = sidebar.getByRole("button", { name: "Sign out" });
  await signOut.focus();
  await page.keyboard.press("Tab");
  for (const name of ["System", "Light", "Dark"]) {
    const radio = theme.getByRole("radio", { name, exact: true });
    const segment = radio.locator("xpath=..");
    await expect(radio).toBeFocused();
    await expect(radio).toBeChecked();
    await expect(segment).toHaveCSS("outline-width", "2px");
    await expect(theme.getByRole("tooltip", { name })).toBeVisible();
    await radio.press("ArrowRight");
  }
  await theme.getByRole("radio", { name: "Dark" }).hover();
  await expect(theme.getByRole("tooltip")).toHaveCount(1);
  await expect(theme.getByRole("tooltip", { name: "Dark" })).toBeVisible();
  await signOut.hover();
  await expect(theme.getByRole("tooltip", { name: "System" })).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(sidebar.getByRole("button", { name: "Collapse sidebar" })).toBeFocused();
  for (const name of ["Light", "Dark", "System"]) {
    const tip = theme.getByRole("tooltip", { name });
    await theme.getByRole("radio", { name, exact: true }).hover();
    await expect(tip).toBeVisible();
    await expect(tip).toBeInViewport({ ratio: 1 });
    await signOut.hover();
    await expect(tip).toBeHidden();
  }
});

test("Automations uses an outline like Settings in the sidebar and phone menu", async ({ page }) => {
  await signIn(page);
  await expectOutlineBolt(page.getByRole("complementary"));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await expectOutlineBolt(page.getByRole("navigation", { name: "Main" }));
});

test.describe("touch navigation", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test("tapping outside the painted theme segments changes the choice and keeps the menu open", async ({ page }) => {
    await signIn(page);
    await page.getByRole("button", { name: "Menu", exact: true }).tap();
    const nav = page.getByRole("navigation", { name: "Main" });
    const theme = nav.getByRole("radiogroup", { name: "Theme" });
    await expectThemeRow(theme);
    for (const name of ["Light", "Dark", "System"]) {
      const radio = theme.getByRole("radio", { name, exact: true });
      const target = await bounds(radio);
      expect(target.height).toBeGreaterThanOrEqual(44);
      expect(target.width).toBe(36);
      await radio.tap({ position: { x: 18, y: name === "Dark" ? target.height - 1 : 1 } });
      await expect(nav).toBeVisible();
      await expect(radio).toBeChecked();
      await expect(theme.getByRole("tooltip")).toHaveCount(0);
    }
  });
});

test("About stays reachable in a short window without trapping focus", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 240 });
  await page.emulateMedia({ colorScheme: "dark" });
  await signIn(page);
  const about = page.getByRole("button", { name: "About Prism3D" });
  const report = page.getByRole("link", { name: /^Report an issue/ });
  const license = page.getByRole("link", { name: /^License, AGPL-3.0-or-later/ });
  const panel = page.getByRole("region", { name: "About Prism3D" });
  const help = page.getByRole("link", { name: "Help", exact: true });
  const close = page.getByRole("button", { name: "Close", exact: true });
  const github = page.getByRole("link", { name: "Prism3D on GitHub" });
  const automations = page.getByRole("link", { name: "Automations", exact: true });
  const settings = page.getByRole("link", { name: "Settings" });
  const collapse = page.getByRole("button", { name: "Collapse sidebar" });
  const toggleTop = (await bounds(collapse)).y;

  await about.press("Enter");
  await expect(about).toBeFocused();
  await expect(about).toBeInViewport({ ratio: 1 });
  expect((await bounds(panel)).y).toBeLessThan((await bounds(about)).y);
  await expect(report).toHaveAttribute("href", "https://github.com/prism3d-app/prism3d/issues/new/choose");
  await expect(report).toHaveAttribute("rel", "noreferrer");
  await expect(page.getByRole("link", { name: /^Release notes/ })).toBeHidden();

  const signOut = page.getByRole("button", { name: "Sign out" });
  for (const control of [report, license, close, github, help, automations, settings, signOut]) {
    await page.keyboard.press("Tab");
    await expect(control).toBeFocused();
    await expect(control).toBeInViewport({ ratio: 1 });
    await expect(control).toHaveCSS("outline-style", "solid");
  }
  // The theme is one tab stop. Its ring is drawn on the option, around the hidden radio.
  const chosen = page.getByRole("radio", { name: "System" });
  await page.keyboard.press("Tab");
  await expect(chosen).toBeFocused();
  await expect(chosen).toBeInViewport({ ratio: 1 });
  await expect(chosen.locator("xpath=..")).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("Tab");
  await expect(collapse).toBeFocused();
  await expect(collapse).toBeInViewport({ ratio: 1 });
  await expect(collapse).toHaveCSS("outline-style", "solid");
  expect((await bounds(collapse)).y).toBe(toggleTop);

  await close.focus();
  await page.keyboard.press("Escape");
  await expect(about).toBeFocused();
  await expect(about).toBeInViewport({ ratio: 1 });
  await expect(report).toBeHidden();
});

test("the phone menu remains reachable while scrolling and dismisses without shifting the page", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 620 });
  await longFleet(page);
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  const close = page.getByRole("button", { name: "Close", exact: true });
  await expect(page.getByRole("button", { name: "Collapse sidebar" })).toBeHidden();
  await expect(page.getByRole("button", { name: "About Prism3D" })).toBeHidden();
  await expect(page.getByRole("link", { name: "Help", exact: true })).toBeHidden();
  await expect(page.getByRole("link", { name: "Prism3D on GitHub" })).toBeHidden();
  const before = await bounds(menu);
  await page.getByRole("article").last().scrollIntoViewIfNeeded();
  const scrolled = await page.evaluate(() => window.scrollY);
  expect(scrolled).toBeGreaterThan(0);
  expect((await bounds(menu)).y).toBe(before.y);

  const nav = page.getByRole("navigation", { name: "Main" });
  await expect(nav).toBeHidden();
  await menu.press("Enter");
  await expect(close).toBeFocused();
  await expect.poll(() => destinations(nav)).toEqual(["/automations", "/settings", "/help"]);
  // The open menu spells each destination and group out, not only its icon.
  for (const name of ["Automations", "Settings", "Help"]) {
    await expect(nav.getByRole("link", { name, exact: true }).getByText(name, { exact: true })).toBeVisible();
  }
  for (const name of ["Printers", "Filament"] as const) {
    await expect(groupButton(nav, name).getByText(name, { exact: true })).toBeVisible();
  }
  await expect(workspaceButton(nav)).toHaveAttribute("aria-expanded", "false");
  await expect(groupButton(nav, "Printers")).toHaveAttribute("data-current-group", "");
  await page.keyboard.press("Tab");
  await expect(groupButton(nav, "Printers")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(nav).toBeHidden();
  await expect(menu).toBeFocused();

  await menu.click();
  await page.keyboard.press("Tab");
  await expect(groupButton(nav, "Printers")).toBeFocused();
  await page.mouse.click(2, 600);
  await expect(nav).toBeHidden();
  await expect(menu).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);

  await menu.press("Enter");
  await nav.getByRole("link", { name: "Settings" }).focus();
  await page.keyboard.press("Tab");
  await expect(nav.getByRole("link", { name: "Help" })).toBeFocused();
  // The menu ends with Sign out and the theme, which is one tab stop.
  await page.keyboard.press("Tab");
  await expect(nav.getByRole("button", { name: "Sign out" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(nav.getByRole("radio", { name: "System" })).toBeFocused();
  await expect(nav.getByRole("radio", { name: "System" })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Tab");
  await expect(nav).toBeHidden();
  const main = page.getByRole("main");
  await expect(main.getByRole("button", { name: "Add printer" })).toBeFocused();

  await menu.click();
  await (await groupLink(nav, "Filament", "My spools")).click();
  await expect(page.getByRole("heading", { name: "My spools", exact: true })).toBeVisible();
  await expect(menu).toHaveAttribute("aria-expanded", "false");
});

test("changing to desktop closes an open phone menu without changing the rail preference", async ({ page }) => {
  const desktop = { width: 1280, height: 720 };
  const phone = { width: 390, height: 620 };
  await page.setViewportSize(desktop);
  await signIn(page);
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await page.setViewportSize(phone);
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  const nav = page.getByRole("navigation", { name: "Main" });
  await expect(nav).toBeVisible();
  const settings = nav.getByRole("link", { name: "Settings" });
  await settings.focus();
  await expect(settings).toBeFocused();

  await page.setViewportSize(desktop);
  await expect(page.getByRole("button", { name: "Expand sidebar" })).toBeFocused();
  await expect(page.getByRole("button", { name: "Menu", exact: true, includeHidden: true })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await page.setViewportSize(phone);
  await expect(nav).toBeHidden();
});

test("the sidebar still works when the browser denies access to storage", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("Storage denied", "SecurityError");
      },
    });
  });
  await signIn(page);
  const collapse = page.getByRole("button", { name: "Collapse sidebar" });
  await collapse.click();
  await expect(page.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
  await page.reload();
  await expect(collapse).toBeVisible();
});
