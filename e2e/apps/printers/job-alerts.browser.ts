import { expect, type Page, test } from "@playwright/test";
import { scope, workshopApi } from "./workshop-fixture";

const recipient = { id: "44444444-4444-4444-8444-444444444444", revision: "22222222-2222-4222-8222-222222222222" };
const name = "Bench alerts";
const destination = { ...recipient, name, provider: "home_assistant", enabled: true, needs_relink: false };
const initial = {
  revision: scope,
  started: null,
  failed: null,
  finished: null,
  destinations: [],
  photos: [],
  plate_check_enabled: false,
  progress: {
    milestones: [25, 50, 75],
    near_end: 95,
    milestones_enabled: false,
    near_end_enabled: false,
    bambu_error_enabled: false,
  },
};
const path = "/?element=printers-settings";
const summaries = "**/api/settings/notifications";
const policy = "**/api/printers/job-alerts";

async function open(page: Page, hosted = false) {
  await workshopApi(page, () => []);
  const photo_destinations = hosted ? [recipient] : [];
  const row = hosted ? { ...destination, provider: "ntfy" } : destination;
  await page.route(summaries, (route) => route.fulfill({ json: { source_revision: scope, destinations: [row] } }));
  const writes: unknown[] = [];
  let saved: unknown = { ...initial, photo_destinations };
  await page.route(policy, (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON();
      writes.push(body);
      saved = { ...body, photo_destinations, revision: "33333333-3333-4333-8333-333333333333" };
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

  test(`review and opt in to printer photos and milestones by keyboard at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const writes = await open(page, true);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await page.getByRole("checkbox", { name, exact: true }).press("Space");
    const photos = page.getByRole("checkbox", { name: `Include photos for ${name}` });
    await expect(photos).not.toBeChecked();
    await expect(page.locator(`[data-photo-disclosure="${recipient.id}"]`)).toBeVisible();
    await photos.press("Space");

    await button("Print events").press("Enter");
    for (const event of [
      "Progress milestones",
      "Approaching completion",
      "Bambu error",
      "Possible plate obstruction",
    ]) {
      const box = page.getByRole("checkbox", { name: event });
      await expect(box).not.toBeChecked();
      await box.press("Space");
    }
    const plate = page.getByRole("checkbox", { name: "Possible plate obstruction" });
    const disclosure = page.locator("[data-plate-check-disclosure]");
    await expect(disclosure).toBeVisible();
    const descriptionId = await disclosure.getAttribute("id");
    if (!descriptionId) throw new Error("The plate check disclosure needs an ID");
    await expect(plate).toHaveAttribute("aria-describedby", descriptionId);
    await button("Back").press("Enter");
    await button("Progress and photos").press("Enter");
    const milestones = page.getByRole("textbox", { name: "Progress milestones (%)" });
    const nearEnd = page.getByRole("textbox", { name: "Near the end (%)" });
    await expect(milestones).toHaveValue("25, 50, 75");
    await expect(nearEnd).toHaveValue("95");
    await milestones.fill("40, 25");
    await expect(button("Review changes")).toBeDisabled();
    await milestones.fill("40, 80");
    await nearEnd.fill("93");
    await button("Review changes").press("Enter");
    await expect(page.getByRole("region", { name: "Review milestones" })).toBeVisible();
    await button("Apply to draft").press("Enter");
    await expect(button("Progress and photos")).toBeFocused();
    expect(writes).toEqual([]);
    await button("Save alerts").press("Enter");
    await expect(page.getByRole("status")).toHaveAttribute("data-state", "saved");
    expect(writes).toEqual([
      {
        ...initial,
        destinations: [recipient],
        photos: [recipient],
        plate_check_enabled: true,
        progress: {
          milestones: [40, 80],
          near_end: 93,
          milestones_enabled: true,
          near_end_enabled: true,
          bambu_error_enabled: true,
        },
      },
    ]);
    await page.reload();
    await expect(photos).toBeChecked();
    await button("Print events").press("Enter");
    await expect(plate).toBeChecked();
    await button("Back").press("Enter");
    await button("Progress and photos").press("Enter");
    await expect(milestones).toHaveValue("40, 80");
    await expect(nearEnd).toHaveValue("93");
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
