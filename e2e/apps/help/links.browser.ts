import { expect, type Locator, test } from "@playwright/test";
import { userSession } from "../session";

test.beforeEach(async ({ page }) => {
  await userSession(page);
});

async function expectFocus(link: Locator, accent: string) {
  await expect(link).toBeFocused();
  await expect(link).toHaveCSS("outline-style", "solid");
  await expect(link).toHaveCSS("outline-width", "2px");
  await expect(link).toHaveCSS("outline-offset", "2px");
  await expect(link).toHaveCSS("outline-color", accent);
}

async function expectInline(paragraph: Locator, link: Locator) {
  await expect(link).toHaveCSS("display", "inline");
  await expect(link).toHaveCSS("text-decoration-line", "underline");
  await expect(link).toHaveCSS("font", await paragraph.evaluate((node) => getComputedStyle(node).font));
  expect(await paragraph.evaluate((node) => node.getBoundingClientRect().height)).toBe(20);
}

for (const colorScheme of ["light", "dark"] as const) {
  const accent = colorScheme === "light" ? "rgb(46, 52, 64)" : "rgb(230, 233, 238)";
  const ink = colorScheme === "light" ? "rgb(35, 38, 45)" : "rgb(236, 238, 241)";
  for (const width of [1356, 390]) {
    test(`Help distinguishes article jumps from external links in ${colorScheme} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      const address = `https://example.test/${"a".repeat(80)}`;
      const label = "Review the restored workshop, check the backup and verify access before reopening";
      await page.route("**/help/help.workshop/index.html", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<p>Read <a data-help="help.upgrades">Restart</a> or <a data-help="help.backups">Restore</a> first.</p>
            <aside data-callout="note"><p>See <a data-help="help.first-sign-in">Sign in</a> for details.</p></aside>
            <p>Then <a data-help="help.backups" data-section="check-before-reopening">${label}</a>.</p>
            <p><a data-external href="${address}">${address}</a></p>`,
        }),
      );
      await page.goto("/help/help/workshop");
      const article = page.getByRole("article");
      const restart = article.getByRole("link", { name: "Restart" });
      const note = article.getByRole("note");
      const signIn = note.getByRole("link");
      const jump = article.getByRole("link", { name: label });
      const exit = article.getByRole("link", { name: address, exact: true });
      await expectInline(article.getByRole("paragraph").first(), restart);
      await expectInline(note.getByRole("paragraph"), signIn);
      await expect(jump).toHaveAttribute("href", "/help/help/backups#check-before-reopening");
      await expect(jump).toHaveCSS("text-decoration-line", "underline");
      await expect(jump).toHaveCSS("color", accent);
      await expect(exit).toHaveText(`${address} ↗`, { useInnerText: true });
      await expect(exit).toHaveCSS("text-decoration-line", "underline");
      await expect(exit).toHaveCSS("color", accent);
      if (width === 390) {
        expect(await jump.evaluate((node) => node.getClientRects().length)).toBeGreaterThan(1);
      }
      expect(await article.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);

      await restart.hover();
      await expect(restart).toHaveCSS("color", ink);
      await page.mouse.move(0, 0);
      await signIn.press("Tab");
      await expectFocus(jump, accent);
      await expect(jump).toHaveCSS("color", ink);
      await page.keyboard.press("Tab");
      await expectFocus(exit, accent);
      await expect(exit).toHaveCSS("color", ink);
      await page.keyboard.press("Shift+Tab");
      await expectFocus(jump, accent);
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL("/help/help/backups#check-before-reopening");
      await expect(article.getByRole("heading", { name: "Check before reopening" })).toBeInViewport();
      await page.goBack();
      await expect(jump).toBeVisible();
      await jump.blur();
      await expect(jump).toHaveCSS("color", accent);
      // Browsers mask visited colors in computed styles. Exercise the same cascade
      // at the same specificity without relying on access to the user's history.
      await page.evaluate(() => {
        for (const sheet of document.styleSheets) {
          for (const rule of sheet.cssRules) {
            if (rule instanceof CSSStyleRule && rule.selectorText.includes(":visited")) {
              rule.selectorText = rule.selectorText.replaceAll(":visited", ":any-link");
            }
          }
        }
      });
      await expect(exit).toHaveCSS("color", colorScheme === "light" ? "rgb(95, 100, 110)" : "rgb(164, 171, 183)");
      await expect(jump).toHaveCSS("color", accent);
    });
  }
}

test("related links form a plain list with individual phone targets", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/help/help/workshop");
  const related = page
    .getByRole("article")
    .getByRole("list")
    .filter({
      has: page.getByRole("link", { name: "Troubleshooting and reporting a problem" }),
    });
  await expect(related).toHaveCSS("list-style-type", "none");
  await expect(related.getByRole("link")).toHaveCount(2);
  for (const link of await related.getByRole("link").all()) {
    await expect(link).toHaveCSS("text-decoration-line", "underline");
    expect((await link.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  }
});

test("Help opens an uninstalled article's public section in a separate tab", async ({ page, context }) => {
  await context.route("https://**", (route) => route.fulfill({ contentType: "text/html", body: "" }));
  await page.goto("/help/help/troubleshooting");
  const exit = page
    .getByRole("article")
    .getByRole("link", { name: "what to check when a project is missing", exact: true });
  const address = "https://prism3d.app/docs/projects/find-project/#if-a-project-is-missing";
  await expect(exit).toHaveAttribute("href", address);
  await expect(exit).toHaveAttribute("rel", "noopener noreferrer");
  await expect(exit).toHaveAttribute("target", "_blank");
  await expect(exit).toHaveCSS("text-decoration-line", "underline");
  const opened = page.waitForEvent("popup");
  await exit.press("Enter");
  const popup = await opened;
  await expect(popup).toHaveURL(address);
  await expect(page).toHaveURL("/help/help/troubleshooting");
  await popup.close();
});
