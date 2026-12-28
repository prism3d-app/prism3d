import { expect, test } from "@playwright/test";
import { samePage } from "./same-page";
import { destinations, workspaceButton } from "./shell-navigation";
import { signIn } from "./sign-in";

test("expanded Workspace opens on hover or Space and dismisses without leaving the current page", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.emulateMedia({ colorScheme: "light" });
  await signIn(page);
  const same = samePage(page);
  const historyLength = await page.evaluate(() => history.length);
  const nav = page.getByRole("navigation", { name: "Main" });
  const trigger = workspaceButton(nav);
  const library = nav.getByRole("link", { name: "Library", exact: true });
  const discover = nav.getByRole("link", { name: "Discover", exact: true });
  const printers = nav.getByRole("link", { name: "All printers", exact: true });
  const heading = page.getByRole("heading", { name: "Printers", exact: true });

  await expect(trigger).toHaveJSProperty("tagName", "BUTTON");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(library).toBeHidden();
  await printers.focus();
  await trigger.hover();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  const controlledLinks = await trigger.evaluate((button) => {
    const target = button.getAttribute("aria-controls");
    const group = target && document.getElementById(target);
    return group ? [...group.querySelectorAll("a")].map((anchor) => anchor.pathname) : null;
  });
  expect(controlledLinks).toEqual(["/workspace/library", "/workspace/discover", "/workspace/cad", "/workspace/slicer"]);
  await expect(library).toHaveJSProperty("tagName", "A");
  await expect(library).toHaveAttribute("href", "/workspace/library");
  await expect(discover).toHaveJSProperty("tagName", "A");
  await expect(discover).toHaveAttribute("href", "/workspace/discover");
  await library.hover();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await heading.hover();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(printers).toBeFocused();

  await trigger.focus();
  await page.keyboard.press("ArrowRight");
  await expect(library).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(discover).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");

  await page.keyboard.press("Space");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Tab");
  await expect(library).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(printers).toHaveAttribute("aria-current", "page");
  await expect(trigger).not.toHaveAttribute("aria-current");
  await expect(page).toHaveURL("/");
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
  same();
});

test.describe("phone Workspace", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 620 } });

  test("phone Workspace opens Library and returns to the Discover bookmark", async ({ page }) => {
    await signIn(page);
    const bookmark = "/workspace/discover?from=bookmark";
    await page.goto(bookmark);
    const same = samePage(page);
    const main = page.getByRole("main");
    const discoverHeading = main.getByRole("heading", { level: 1, name: "Discover", exact: true });
    await expect(discoverHeading).toBeVisible();
    const nav = page.getByRole("navigation", { name: "Main" });
    const trigger = workspaceButton(nav);
    const discover = nav.getByRole("link", { name: "Discover", exact: true });
    const library = nav.getByRole("link", { name: "Library", exact: true });
    const menu = page.getByRole("button", { name: "Menu", exact: true });
    await menu.tap();
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(discover).toBeHidden();
    await trigger.tap();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect
      .poll(() => destinations(nav))
      .toEqual(["/workspace/library", "/workspace/discover", "/automations", "/settings", "/help"]);
    await expect(discover).toHaveAttribute("aria-current", "page");
    await expect(library).not.toHaveAttribute("aria-current");
    await expect(trigger).not.toHaveAttribute("aria-current");
    await expect(library).toHaveAttribute("href", "/workspace/library");
    await expect(page).toHaveURL(bookmark);
    await discover.focus();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(nav).toBeVisible();

    await trigger.tap();
    await library.tap();
    await expect(nav).toBeHidden();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await expect(page).toHaveURL("/workspace/library");
    await expect(main.getByRole("heading", { level: 1, name: "Library", exact: true })).toBeVisible();
    await menu.tap();
    await trigger.tap();
    await expect(library).toHaveAttribute("aria-current", "page");
    await expect(discover).not.toHaveAttribute("aria-current");
    await expect(discover).toHaveAttribute("href", "/workspace/discover");
    await discover.tap();
    await expect(nav).toBeHidden();
    await expect(page).toHaveURL(bookmark);
    await expect(discoverHeading).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL("/workspace/library");
    same();
  });
});
