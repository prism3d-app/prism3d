import type { APIRequestContext, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { machines, ownerRows } from "./owner-database";
import { test } from "./owner-session";
import { addSpare, partCounts } from "./printers-parts-flow";
import { connectPrinter, printerProtocol } from "./printers-protocol";

async function offlinePrinter(page: Page, request: APIRequestContext) {
  await page.goto("/");
  await page.getByRole("button", { name: "Add printer" }).first().click();
  await page.getByLabel("Printer name").fill("Maintenance fixture");
  await page.getByLabel("Address").fill("127.0.0.1:9090");
  await page.getByLabel("API key").fill("maintenance-fixture");
  expect((await connectPrinter(page)).status()).toBe(201);
  const printer = page.getByRole("article").filter({ has: page.getByRole("heading", { name: "Maintenance fixture" }) });
  await expect(printer).toBeVisible();
  const protocol = printerProtocol();
  expect(await (await request.post(`${protocol}/fixtures/maintenance/offline`)).json()).toEqual({ offline: true });
  await expect(printer.getByText("Offline", { exact: true })).toBeVisible({ timeout: 40_000 });
  return { printer, protocol };
}

test("an offline shared printer keeps maintenance across visits without receiving a command", async ({
  page,
  request,
}) => {
  const { printer, protocol } = await offlinePrinter(page, request);
  await page.goto("/printers/maintenance");
  await page.getByRole("button", { name: "Add entry" }).click();
  const add = page.getByRole("form", { name: "Add entry" });
  await add.getByRole("combobox", { name: "Printer" }).selectOption({ label: "Maintenance fixture" });
  await add.getByLabel("What was done").fill("Cleaned the print sheet");
  await add.getByLabel("Date", { exact: true }).fill("2024-12-12");
  await add.getByLabel("Part of the printer (optional)").fill("Bed");
  await add.getByLabel("Note (optional)").fill("Let it cool first.");
  await add.getByRole("button", { name: "Add entry" }).click();
  const entry = page.getByRole("article", { name: "Cleaned the print sheet" });
  await expect(entry).toBeVisible();
  expect(ownerRows(machines, () => "select performed_on, part, note from printer_maintenance")).toEqual([
    { performed_on: "2024-12-12", part: "Bed", note: "Let it cool first." },
  ]);
  await page.setViewportSize({ width: 390, height: 844 });
  await entry.getByRole("link", { name: "Maintenance fixture" }).click();
  await expect(page.getByRole("heading", { name: "Maintenance fixture" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "History", exact: true })).toBeVisible();
  await entry.getByRole("button", { name: "Correct" }).click();
  const edit = page.getByRole("form", { name: "Correct entry" });
  await expect(edit.getByLabel("Date", { exact: true })).toHaveValue("2024-12-12");
  await edit.getByLabel("Part of the printer (optional)").fill("PEI sheet");
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" && /\/api\/printers\/[^/]+\/maintenance\/[^/]+$/.test(response.url()),
  );
  await edit.getByRole("button", { name: "Save changes" }).click();
  expect((await saved).status()).toBe(204);
  await expect(entry.getByRole("heading", { name: "Cleaned the print sheet · PEI sheet", exact: true })).toBeVisible();

  await test.step("calendar reminders are linked from Cards and Compact without changing offline status", async () => {
    await page.getByRole("button", { name: "Add task" }).click();
    const form = page.getByRole("form", { name: "Add task" });
    await form.getByLabel("Task", { exact: true }).fill("Check desiccant");
    await form.getByLabel("Part of the printer (optional)").fill("AMS 2");
    await form.getByLabel("Last done (optional)").fill("2024-01-31");
    await form.getByRole("button", { name: "Add task" }).click();
    const task = page.getByRole("region", { name: "Tasks" }).getByRole("article", { name: "Check desiccant" });
    await expect(task).toHaveAttribute("data-task-state", "due");
    expect(
      ownerRows(machines, () => "select work, part from printer_maintenance_tasks where work = 'Check desiccant'"),
    ).toEqual([{ work: "Check desiccant", part: "AMS 2" }]);

    await page.goto("/");
    const link = printer.getByRole("link", { name: "1 maintenance task due" });
    for (const layout of ["Cards", "Compact"]) {
      await page.getByRole("button", { name: layout, exact: true }).click();
      await expect(link).toBeVisible();
      await expect(printer.getByText("Offline", { exact: true })).toBeVisible();
      await expect(printer.getByRole("region", { name: "Fitted" })).toHaveCount(0);
    }
    await link.click();
    await expect(task).toBeVisible();
    await expect(page.getByRole("heading", { name: "Maintenance fixture", level: 1 })).toBeVisible();
  });

  await test.step("a completion can be undone or backdated on a phone", () => exerciseCompletion(page));

  await test.step("explicit stock use and undo change only the selected spare", () => exercisePartUse(page));

  await test.step("Admin hours and a combined reminder work while the printer is offline", () =>
    exerciseOfflineHours(page));

  expect(await (await request.get(`${protocol}/fixtures/maintenance/commands`)).json()).toEqual({ commands: 0 });
});

async function exerciseCompletion(page: Page) {
  const task = page.getByRole("region", { name: "Tasks" }).getByRole("article", { name: "Check desiccant" });
  const mark = task.getByRole("button", { name: "Mark done" });
  await mark.click();
  await expect(task).toHaveAttribute("data-task-state", "scheduled");
  await task.getByRole("button", { name: "Undo" }).click();
  await expect(task).toHaveAttribute("data-task-state", "due");
  expect(ownerRows(machines, () => "select performed_on from printer_maintenance where task_id is not null")).toEqual([
    { performed_on: "2024-01-31" },
  ]);

  await mark.click();
  await task.getByRole("button", { name: "Add details" }).click();
  const details = page.getByRole("form", { name: "Add details" });
  await details.getByLabel("Date").fill("2024-03-31");
  await details.getByLabel("Note (optional)").fill("Refilled offline.");
  await details.getByRole("button", { name: "Save changes" }).click();
  await expect(task).toHaveAttribute("data-task-state", "due");
  await page.reload();
  await expect(task).toHaveAttribute("data-task-state", "due");
  expect(
    ownerRows(
      machines,
      () => "select performed_on, note from printer_maintenance where note is not null order by performed_on",
    ),
  ).toEqual([
    { performed_on: "2024-03-31", note: "Refilled offline." },
    { performed_on: "2024-12-12", note: "Let it cool first." },
  ]);
}

async function exercisePartUse(page: Page) {
  const maintenance = page.url();
  const name = "Maintenance desiccant";
  const part = await addSpare(page, name);
  await page.goto(maintenance);
  const task = page.getByRole("region", { name: "Tasks" }).getByRole("article", { name: "Check desiccant" });
  await task.getByRole("button", { name: "Mark done" }).click();
  await task.getByRole("button", { name: "Add details" }).click();
  expect(await partCounts(page, part)).toMatchObject({ on_hand: 2 });

  const details = page.getByRole("form", { name: "Add details" });
  await details.getByRole("combobox", { name: "Part used (optional)" }).selectOption(part);
  await details.getByRole("button", { name: "Save changes" }).click();
  const history = page.getByRole("region", { name: "Printer history" });
  await expect(history.getByText(`Used ${name}`, { exact: true })).toBeVisible();
  expect(await partCounts(page, part)).toMatchObject({ on_hand: 1 });

  await task.getByRole("button", { name: "Undo" }).click();
  await expect(history.getByText(`Used ${name}`, { exact: true })).toHaveCount(0);
  expect(await partCounts(page, part)).toMatchObject({ on_hand: 2 });
}

async function exerciseOfflineHours(page: Page) {
  const meter = page.getByRole("region", { name: "Print hours" });
  const currentHours = meter.getByRole("paragraph").filter({ hasText: /^412 h$/ });
  await meter.getByRole("button", { name: "Enter hours" }).click();
  const hours = page.getByRole("form", { name: "Print hours for Maintenance fixture" });
  await hours.getByLabel("Print hours so far").fill("412");
  await hours.getByRole("button", { name: "Save print hours" }).click();
  await expect(currentHours).toBeVisible();

  await page.getByRole("button", { name: "Add task" }).click();
  const form = page.getByRole("form", { name: "Add task" });
  await form.getByLabel("Task", { exact: true }).fill("Replace nozzle");
  await form.getByRole("radio", { name: "Whichever comes first" }).check();
  await form.getByLabel("Print hours between reminders").fill("300");
  await form.getByRole("button", { name: "Add task" }).click();
  const task = page.getByRole("region", { name: "Tasks" }).getByRole("article", { name: "Replace nozzle" });
  await expect(task).toHaveAttribute("data-task-state", "scheduled");
  await expect(task).toContainText("300 print hours");
  await page.reload();
  await expect(task).toHaveAttribute("data-task-state", "scheduled");
  await expect(currentHours).toBeVisible();

  await task.getByRole("button", { name: "Mark done" }).click();
  await task.getByRole("button", { name: "Add details" }).click();
  const details = page.getByRole("form", { name: "Add details" });
  await details.getByLabel("Date").fill("2024-12-12");
  await details.getByRole("button", { name: "Save changes" }).click();
  await expect(task).toHaveAttribute("data-task-state", "due");
  await expect(task.getByText("Print hours at the last completion are unavailable.", { exact: false })).toBeVisible();
}

test("a new printer starts with editable, sourced maintenance recommendations", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Add printer" }).first().click();
  await page.getByRole("combobox", { name: "Model" }).click();
  await page.getByRole("option", { name: /Snapmaker U1/ }).click();
  await page.getByLabel("Printer name").fill("U1 maintenance defaults");
  await page.getByLabel("Address").fill("127.0.0.1:9090");
  await page.getByLabel("API key").fill("idle-token");
  expect((await connectPrinter(page)).status()).toBe(201);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/printers/maintenance");
  await page
    .getByRole("navigation", { name: "History by printer" })
    .getByRole("link", { name: "U1 maintenance defaults" })
    .click();
  const region = page.getByRole("region", { name: "Recommended tasks" });
  await expect(region).toBeVisible();
  const pogo = page.getByRole("region", { name: "Tasks" }).getByRole("article", { name: /pogo pins/i });
  await expect(pogo).toHaveAttribute("data-task-recommendation", "default");
  await expect(pogo).toContainText("4–6 months");
  await expect(pogo.locator("[data-recommendation-source]")).toHaveAttribute(
    "href",
    /^https:\/\/wiki\.snapmaker\.com\//,
  );

  await pogo.getByRole("button", { name: /Change interval|Edit/ }).click();
  const form = page.getByRole("form", { name: "Edit task" });
  const interval = form.locator("[name=interval_count]");
  await expect(interval).toHaveValue("5");
  await interval.fill("5.5");
  await form.getByRole("button", { name: "Save changes" }).click();
  await expect(pogo).toHaveAttribute("data-task-recommendation", "changed");
  await page.reload();
  await expect(pogo).toHaveAttribute("data-task-recommendation", "changed");

  await region.locator("[data-recommendations-manage]").click();
  await region.getByRole("switch", { name: "Recommended tasks" }).click();
  await expect(pogo).toHaveAttribute("data-task-state", "paused");
  await page.reload();
  await expect(pogo).toHaveAttribute("data-task-state", "paused");
});
