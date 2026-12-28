import { expect, type Page, test } from "@playwright/test";
import {
  choices,
  combined,
  entry,
  highPower,
  history,
  id,
  measured,
  passed,
  revision,
} from "../../../apps/automations/web/src/elements/page/__tests__/fixtures";

const endpoint = "**/api/automations/editor";
const admin = { role: "admin", profile: "A", version: 1 };
const list = { List: { choices, rules: [entry] } };
const button = (page: Page, name: string | RegExp) =>
  page.getByRole("button", { name, exact: typeof name === "string" });

async function open(page: Page, width: number) {
  await page.setViewportSize({ width, height: 844 });
  await page.route("**/api/session/permissions", (route) => route.fulfill({ json: admin }));
  await page.route(endpoint, (route) => {
    const body: unknown = route.request().postDataJSON();
    if (body && typeof body === "object" && "Validate" in body) return route.fulfill({ json: "Valid" });
    const json = body === "List" ? list : body === "History" ? { History: history } : { Preview: [passed] };
    return route.fulfill({ json });
  });
  await page.goto("/automations?editor");
  await expect(button(page, "New automation")).toBeVisible();
}

async function fits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

for (const width of [1356, 390]) {
  test(`keyboard Cancel and Escape restore the initiating control and draft at ${width}px`, async ({ page }) => {
    await open(page, width);
    await button(page, /Drying complete/).press("Enter");
    await page.keyboard.press("Tab");
    await expect(button(page, "Edit")).toBeFocused();
    await page.keyboard.press("Enter");
    const field = page.getByRole("textbox");
    await field.fill("Keep this change");
    const above = page.getByRole("spinbutton");
    await above.fill("30");
    for (const picker of [/Condition/, /Notify/]) {
      const invoking = button(page, picker);
      await invoking.press("Enter");
      await button(page, "Cancel").press("Space");
      await expect(invoking).toBeFocused();
      await expect(invoking).toBeInViewport();
      await page.keyboard.press("Enter");
      await page.keyboard.press("Escape");
      await expect(invoking).toBeFocused();
      await expect(field).toHaveValue("Keep this change");
      await expect(above).toHaveValue("30");
      await fits(page);
    }
    await button(page, "Review changes").click();
    await button(page, "Validate").click();
    await expect(button(page, "Preview")).toBeEnabled();
    const preview = page.waitForRequest(endpoint);
    await button(page, "Preview").click();
    expect((await preview).postDataJSON()).toEqual({
      Preview: { id, expected: revision, rule: combined, name: "Keep this change" },
    });
    await expect(page.locator("[data-result=Passed] data")).toHaveAttribute("value", "42");
    await expect(page.locator("time").first()).toHaveAttribute("datetime", passed.fact.at);
    await expect(page.locator("time").last()).toHaveAttribute("datetime", measured.at);
    await fits(page);
    await page.keyboard.press("Escape");
    await expect(field).toHaveValue("Keep this change");
  });

  test(`history opens combined evidence directly, then conceals restricted evidence at ${width}px`, async ({
    page,
  }) => {
    await open(page, width);
    await button(page, "Run history").click();
    const first = button(page, /Drying complete/);
    await first.press("Enter");
    await expect(page.locator('[data-delivery="Delivered"] [data-result="Passed"]')).toBeVisible();
    await fits(page);
    await button(page, "Back to history").click();
    await expect(first).toBeFocused();
    await button(page, /Restricted/).click();
    await expect(page.getByRole("alert")).toHaveAttribute("data-error", "Restricted");
    await expect(page.locator("data, time")).toHaveCount(0);
  });
}

test("sustained power has a separate trigger and save stays disabled on insufficient capture", async ({ page }) => {
  await open(page, 390);
  await button(page, "New automation").click();
  await button(page, /Bench meter/).click();
  await page.getByLabel("Above (W)").fill("50");
  await page.getByLabel("For at least (minutes)").fill("5");
  await button(page, /Notify/).click();
  await button(page, /Workshop alerts/).click();
  await button(page, "Review automation").click();
  await button(page, "Validate").click();
  await expect(button(page, "Preview")).toBeEnabled();
  await page.route(endpoint, (route) => route.fulfill({ status: 422, json: { code: "Insufficient" } }));
  const preview = page.waitForRequest(endpoint);
  await button(page, "Preview").click();
  expect((await preview).postDataJSON().Preview.rule).toEqual(highPower);
  await expect(page.getByRole("alert")).toHaveAttribute("data-error", "Insufficient");
  await expect(button(page, "Save disabled")).toBeDisabled();
});

test("an outage recovers, but a subsequent access refusal clears the entire editor", async ({ page }) => {
  await open(page, 1356);
  await page.route(endpoint, (route) => route.fulfill({ status: 503 }), { times: 1 });
  await button(page, "Refresh").click();
  await expect(page.getByRole("alert")).toHaveAttribute("data-error", "Unavailable");
  await button(page, "Try again").click();
  await button(page, /Drying complete/).click();
  await button(page, "Edit").click();
  await button(page, "Review changes").click();
  await button(page, "Validate").click();
  await expect(button(page, "Preview")).toBeEnabled();
  await page.route(endpoint, (route) => route.fulfill({ status: 403 }));
  await button(page, "Preview").click();
  await expect(page.getByRole("alert")).toHaveAttribute("data-error", "Forbidden");
  await expect(page.getByRole("button")).toHaveCount(0);
  await expect(page.locator("data, time")).toHaveCount(0);
});

test("losing resource access while browsing history hides previously visible evidence", async ({ page }) => {
  await open(page, 390);
  await button(page, "Run history").click();
  await expect(button(page, /Drying complete/)).toBeVisible();
  await page.route(endpoint, (route) => route.fulfill({ json: { History: ["Restricted"] } }));
  await button(page, /Drying complete/).press("Enter");
  await expect(page.getByRole("alert")).toHaveAttribute("data-error", "Restricted");
  await expect(page.locator("time, data, [data-decision]")).toHaveCount(0);
  await button(page, "Back to history").press("Enter");
  await expect(button(page, /Restricted/)).toBeFocused();
});

test("create with no registered input, enable, disable and delete use fresh server revisions", async ({ page }) => {
  await open(page, 390);
  await button(page, "New automation").click();
  await button(page, /Sunlu/).click();
  await page.getByRole("textbox").fill(entry.name);
  await button(page, /Condition/).click();
  await button(page, /Dry storage/).click();
  await button(page, /Notify/).click();
  await button(page, /Workshop alerts/).click();
  await button(page, "Review automation").click();
  await button(page, "Validate").click();
  await expect(button(page, "Preview")).toBeEnabled();
  await page.route(endpoint, (route) => route.fulfill({ json: "PreviewUnavailable" }), { times: 1 });
  const simulated = page.waitForRequest(endpoint);
  await button(page, "Preview").click();
  const draft = (await simulated).postDataJSON().Preview;
  expect(draft.rule).toEqual(combined);
  await expect(page.locator('[data-state="unregistered"]')).toBeVisible();
  await expect(page.locator("time")).toHaveCount(0);
  let saved = { ...entry.status, id: draft.id };
  let removed = false;
  await page.route(endpoint, (route) => {
    if (route.request().postDataJSON() === "List") {
      const rules = removed ? [] : [{ ...entry, status: saved }];
      return route.fulfill({ json: { List: { choices, rules } } });
    }
    return route.fulfill({ json: "Changed" });
  });
  const save = page.waitForRequest(endpoint);
  await button(page, "Save disabled").click();
  expect((await save).postDataJSON()).toEqual({ Save: draft });
  for (const kind of ["Enable", "Disable", "Delete"]) {
    const expected = saved.revision;
    const mode = kind === "Enable" ? "Enabled" : "Disabled";
    await expect(page.locator("[data-mode]")).toHaveAttribute("data-mode", saved.rule.mode);
    await button(page, /Drying complete/).click();
    await button(page, kind).click();
    saved = { ...saved, revision: kind === "Enable" ? id : revision, rule: { ...combined, mode } };
    removed = kind === "Delete";
    const changed = page.waitForRequest(endpoint);
    await button(page, `${kind} automation`).click();
    const version = { id: draft.id, expected };
    expect((await changed).postDataJSON()).toEqual(removed ? { Delete: version } : { SetMode: { ...version, mode } });
  }
  await expect(page.locator('[data-result="deleted"]')).toBeVisible();
  await expect(page.locator("[data-mode]")).toHaveCount(0);
});
