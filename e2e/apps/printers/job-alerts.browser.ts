import { expect, type Page, test } from "@playwright/test";
import { scope, workshopApi } from "./workshop-fixture";

const recipient = { id: "44444444-4444-4444-8444-444444444444", revision: "22222222-2222-4222-8222-222222222222" };
const name = "Bench alerts";
const destination = { ...recipient, name, provider: "home_assistant", enabled: true, needs_relink: false };
const initial = { revision: scope, started: null, failed: null, finished: null, destinations: [] };
const path = "/?element=printers-settings";
const summaries = "**/api/settings/notifications";
const policy = "**/api/printers/job-alerts";

async function open(page: Page) {
  await workshopApi(page, () => []);
  await page.route(summaries, (route) =>
    route.fulfill({ json: { source_revision: scope, destinations: [destination] } }),
  );
  const writes: unknown[] = [];
  let saved: unknown = initial;
  await page.route(policy, (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON();
      writes.push(body);
      saved = { ...body, revision: "33333333-3333-4333-8333-333333333333" };
    }
    return route.fulfill({ json: saved });
  });
  await page.goto(path);
  return writes;
}

for (const width of [1356, 390]) {
  test(`keyboard alert editing, preview and policy reload at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const writes = await open(page);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const events = button("Print events");
    const recipientBox = page.getByRole("checkbox", { name });
    await expect(recipientBox).not.toBeChecked();
    await recipientBox.press("Space");
    await events.press("Enter");
    const started = page.getByRole("checkbox", { name: "Print started" });
    await expect(started).not.toBeChecked();
    await started.press("Space");
    await page.keyboard.press("Tab");
    await expect(button("Print started")).toBeFocused();
    await page.keyboard.press("Enter");
    const message = page.getByRole("textbox", { name: "Message" });
    await message.fill("Discard");
    await button("Cancel").press("Enter");
    await expect(button("Print started")).toBeFocused();
    await button("Back").press("Enter");
    await expect(events).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(button("Message templates")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(button("Print failed")).toBeDisabled();
    await button("Print started").press("Enter");
    await message.fill("{file}");
    await expect(message).toHaveAttribute("aria-invalid", "true");
    await expect(button("Preview")).toBeDisabled();
    await message.fill("S/{printer}");
    await page.keyboard.press("Tab");
    await expect(button("Preview")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByText("S/Atlas", { exact: true })).toBeVisible();
    await button("Edit").press("Enter");
    await expect(message).toBeFocused();
    await button("Preview").press("Enter");
    await button("Apply to draft").press("Enter");
    expect(writes).toEqual([]);
    await button("Save alerts").press("Enter");
    await expect(page.getByRole("status")).toHaveAttribute("data-state", "saved");
    expect(writes).toEqual([{ ...initial, destinations: [recipient], started: "S/{printer}" }]);
    await page.reload();
    await expect(recipientBox).toBeChecked();
    await events.click();
    await expect(started).toBeChecked();
    await button("Print started").click();
    await expect(message).toHaveValue("S/{printer}");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test("a revoked save removes recipient and message controls without exposing the refusal", async ({ page }) => {
  await open(page);
  await page.getByRole("checkbox", { name }).check();
  await page.route(policy, (route) => route.fulfill({ status: 403, json: { error: "private failure" } }));
  await page.getByRole("button", { name: "Save alerts" }).click();
  await expect(page.getByRole("region", { name: "Printer alerts" })).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name })).toHaveCount(0);
  await expect(page.getByText("private failure")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Fleet display" })).toBeVisible();
});
