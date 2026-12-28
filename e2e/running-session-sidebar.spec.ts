import { expect, type Locator, type Page, test } from "@playwright/test";
import { standIn } from "./running-session";
import { samePage } from "./same-page";
import { workspaceButton } from "./shell-navigation";
import { signIn } from "./sign-in";
import { installStandIn, standInCad } from "./stand-in-app";

const states = {
  open: { label: "Design open", background: "--surface", text: "--muted" },
  working: { label: "Agent working", background: "--surface", text: "--muted" },
  stopped: { label: "Agent stopped · Error", background: "--danger-bg", text: "--danger" },
} as const;

const wide = { width: 1360, height: 960 };
const phone = { width: 390, height: 844 };

/** Open a design in a wide window, in the state the caller asks for. */
async function openDesign(page: Page, state: keyof typeof states = "working") {
  await page.setViewportSize(wide);
  await signIn(page);
  await installStandIn(page, "", "cad");
  await page.goto("/help");
  const app = standIn(page, "CAD");
  const before = await app.start();
  if (state === "stopped") await page.getByRole("button", { name: "Stop with an error" }).click();
  if (state === "open") await page.getByRole("button", { name: "Finish work" }).click();
  await expect(app.design).toHaveAttribute("data-state", state);
  const link = app.sidebar.getByRole("link", { name: `Return to Spool holder · ${states[state].label}`, exact: true });
  return { app, before, link };
}

/** The link lines up with the sections above it. */
async function inline(link: Locator) {
  const box = await link.boundingBox();
  if (!box) throw new Error("Expected a visible link");
  return { x: box.x, width: box.width };
}

/** A color token as the browser reports it. */
const color = (page: Page, token: string) =>
  page.evaluate((name) => {
    const probe = document.createElement("i");
    probe.style.color = `var(${name})`;
    document.body.append(probe);
    const { color: value } = getComputedStyle(probe);
    probe.remove();
    return value;
  }, token);

for (const state of ["open", "working", "stopped"] as const) {
  test(`a session that is ${state} shows in the sidebar, the rail and the phone header`, async ({ page }) => {
    const { app, link } = await openDesign(page, state);
    const { label, background, text } = states[state];
    await expect(link).toHaveCount(0);
    await app.visit("Library");
    const surface = await color(page, background);
    const ink = await color(page, text);
    await expect(link).toHaveCSS("background-color", surface);
    await expect(link.getByText(label, { exact: true })).toHaveCSS("color", ink);
    const workspace = workspaceButton(app.sidebar);
    await expect(workspace).toHaveAttribute("aria-expanded", "true");
    await expect(link).toHaveAttribute("href", standInCad);
    await workspace.click();
    await expect(workspace).toHaveAttribute("aria-expanded", "false");
    expect(await link.boundingBox()).toMatchObject({ ...(await inline(workspace)), height: 60 });
    expect(await link.locator("svg").boundingBox()).toMatchObject({ x: 25, width: 24, height: 24 });
    await expect(link).not.toHaveAttribute("aria-current");

    await app.sidebar.getByRole("button", { name: "Collapse sidebar" }).click();
    expect(await link.boundingBox()).toMatchObject({ ...(await inline(workspace)), width: 44, height: 44 });
    await link.hover();
    await expect(
      app.sidebar.getByRole("tooltip", { name: `Return to Spool holder · ${label}`, exact: true }),
    ).toBeVisible();

    await page.setViewportSize(phone);
    await expect(link).toBeHidden();
    const status = page.getByText(`${label} · Widen this window to return.`);
    await expect(status).toHaveCSS("color", ink);
    const row = page.locator(".open-work-row");
    await expect(row).toHaveCSS("background-color", surface);
    expect(await row.boundingBox()).toMatchObject({ x: 0, y: 60, width: 390, height: 55 });
    await expect(row.getByRole("link")).toHaveCount(0);
  });
}

test("the keyboard follows the link to the same session, and closing it removes the link", async ({ page }) => {
  const { app, before, link } = await openDesign(page);
  const same = samePage(page);
  await app.visit("Library");
  await app.sidebar.getByRole("link", { name: "Production", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(link).toBeFocused();
  await expect(link).toHaveCSS("outline-width", "2px");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(standInCad);
  await app.expectSame(before);
  await expect(link).toHaveCount(0);

  await page.getByRole("button", { name: "Close design" }).click();
  await app.visit("Library");
  await expect(link).toHaveCount(0);
  same();
});

test("a change of state is announced in another section", async ({ page }) => {
  const { app } = await openDesign(page);
  await app.visit("Library");
  const announcement = app.sidebar.getByRole("status");
  await expect(announcement).toBeEmpty();
  const session = await app.session();
  await session.evaluate((design) => design.send("stopped"));
  await expect(app.sidebar.getByText("Spool holder · Agent stopped · Error", { exact: true })).toHaveRole("status");
});

test("signing out removes the nested shortcut and ends its session before the next page answers", async ({ page }) => {
  const { app, before, link } = await openDesign(page);
  await app.visit("Library");
  await expect(link).toBeVisible();
  const answer = Promise.withResolvers<void>();
  await page.route("**/logout", async (route) => {
    await answer.promise;
    await route.continue();
  });
  const closed = before.worker.waitForEvent("close");
  await page.getByRole("button", { name: "Sign out" }).click({ noWaitAfter: true });
  try {
    await closed;
    await expect(link).toHaveCount(0);
  } finally {
    answer.resolve();
  }
  await expect(app.sidebar.getByRole("button", { name: "Sign out" })).toHaveCount(0);
});

test("narrowing the window keeps the design running, and widening it brings the design back; its status stays under the header", async ({
  page,
}) => {
  const { app, before } = await openDesign(page);
  const same = samePage(page);
  await page.setViewportSize(phone);
  const status = page.getByText("Agent working · Widen this window to return.", { exact: true });
  await expect(status).toBeVisible();
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  const menu = page.getByRole("navigation", { name: "Main" });
  await expect(menu.getByRole("link", { name: /Return to/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page.setViewportSize(wide);
  await expect(status).toBeHidden();
  await app.expectSame(before);

  await app.visit("Help");
  await page.setViewportSize(phone);
  await page.evaluate(() => window.scrollTo(0, 400));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(400);
  expect(await page.locator(".open-work-row").boundingBox()).toMatchObject({ y: 60 });
  same();
});
