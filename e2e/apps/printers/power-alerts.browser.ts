import { expect, test } from "@playwright/test";
import { scope, workshopApi } from "./workshop-fixture";

const meter = {
  name: "Workshop watt meter",
  binding: "33333333-3333-4333-8333-333333333333",
  source_revision: "11111111-1111-4111-8111-111111111111",
  fresh: false,
};
const target = { id: "44444444-4444-4444-8444-444444444444", revision: "22222222-2222-4222-8222-222222222222" };
const recipient = { ...target, name: "Bench alerts", provider: "ntfy", enabled: true, needs_relink: false };
const route = "**/api/printers/power-alerts";
const path = "/?element=printers-settings";

for (const width of [1356, 390]) {
  test(`reviews exact read-only power alert inputs by keyboard at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await workshopApi(page, () => []);
    const writes: unknown[] = [];
    const otherOperations: string[] = [];
    let policy: unknown = null;
    await page.route(route, (route) => route.fulfill({ json: [{ id: scope, name: "Bench", meter, policy }] }));
    await page.route("**/api/settings/notifications", (route) =>
      route.fulfill({ json: { destinations: [recipient] } }),
    );
    await page.route(`${route}/${scope}`, (route) => {
      const body = route.request().postDataJSON();
      writes.push(body);
      policy = { ...body.configuration, enabled: true, printer_id: scope, revision: scope };
      return route.fulfill({ json: policy });
    });
    page.on("request", (request) => {
      if (request.method() !== "GET" && new URL(request.url()).pathname !== `/api/printers/power-alerts/${scope}`)
        otherOperations.push(request.url());
    });
    await page.goto(path);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const opener = button("Edit power alert for Bench");
    await opener.press("Enter");
    await page.keyboard.press("Tab"); // Help
    await page.keyboard.press("Tab");
    const toggle = page.getByRole("switch", { name: "Power alerts" });
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await toggle.press("Space");
    await expect(button("Select Workshop watt meter")).toBeEnabled();
    await page.keyboard.press("Tab");
    await expect(button("Select Workshop watt meter")).toBeFocused();
    await page.keyboard.press("Enter");
    const threshold = page.getByRole("spinbutton", { name: "Above (W)" });
    await expect(threshold).toHaveValue("");
    await expect(threshold).toBeFocused();
    await expect(button("Review")).toBeDisabled();
    await threshold.fill("252.5");
    await page.getByRole("checkbox", { name: "Bench alerts" }).press("Space");
    await button("Edit message").press("Enter");
    const message = page.getByRole("textbox", { name: "Message" });
    await expect(message).toBeFocused();
    await message.fill("{printer} drew {watts} W.");
    await button("Preview").press("Enter");
    await expect(page.getByText("Bench drew 268 W.")).toBeVisible();
    await button("Apply to draft").press("Enter");
    await expect(button("Edit message")).toBeFocused();
    expect(writes).toEqual([]);
    await button("Review").press("Enter");
    await expect(page.getByRole("region", { name: "Review power alert" })).toBeFocused();
    await expect(page.getByText("Above 252.5 W · Workshop watt meter")).toBeVisible();
    await expect(page.getByText("Bench alerts", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(button("Review")).toBeFocused();
    expect(writes).toEqual([]);
    await button("Review").press("Enter");
    await button("Save alert").press("Enter");
    await expect(page.getByText("Power alert saved.")).toBeVisible();
    await expect(opener).toBeFocused();
    expect(writes).toEqual([
      {
        revision: null,
        configuration: {
          binding: meter.binding,
          source_revision: meter.source_revision,
          threshold: 252.5,
          destinations: [target],
          message: "{printer} drew {watts} W.",
        },
      },
    ]);
    expect(otherOperations).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test("the unavailable meter cannot be substituted; disable remains reviewable", async ({ page }) => {
  await workshopApi(page, () => []);
  const policy = {
    printer_id: scope,
    revision: scope,
    binding: meter.binding,
    source_revision: meter.source_revision,
    threshold: 250,
    destinations: [target],
    message: "{printer} is using {watts} W.",
    enabled: true,
  };
  await page.route(route, (route) => route.fulfill({ json: [{ id: scope, name: "Bench", meter: null, policy }] }));
  await page.route("**/api/settings/notifications", (route) => route.fulfill({ status: 503 }));
  await page.goto(path);
  await expect(page.getByText("Paused · Review the current watt meter")).toBeVisible();
  await page.getByRole("button", { name: "Edit power alert for Bench" }).click();
  await expect(page.getByText("The watt meter is unavailable.", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Review", exact: true })).toBeDisabled();
  await page.getByRole("switch", { name: "Power alerts" }).click();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.getByText("Turn off this printer’s power alert.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save alert" })).toBeEnabled();
});
