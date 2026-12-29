import { expect } from "@playwright/test";
import { machines, ownerRows } from "./owner-database";
import { test } from "./owner-session";
import { connectPrinter, printerProtocol } from "./printers-protocol";

test("an offline shared printer keeps maintenance across visits without receiving a command", async ({
  page,
  request,
}) => {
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
  expect(await (await request.get(`${protocol}/fixtures/maintenance/commands`)).json()).toEqual({ commands: 0 });
});
