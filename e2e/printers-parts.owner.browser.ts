import { expect } from "@playwright/test";
import { machines, ownerRows } from "./owner-database";
import { test } from "./owner-session";
import { addSpare, openSpare, openSupplies, spareRow, suppliesApi } from "./printers-parts-flow";

test("standalone Printers keeps supply counts and shows when to reorder", async ({ page }) => {
  const name = "Grease tubes";
  const spare = await addSpare(page, name);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Change count" }).click();
  await page.getByRole("button", { name: "Used", exact: true }).click();
  await page.getByLabel("How many were used", { exact: true }).fill("1");
  const changed = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `${suppliesApi}/${spare}/stock` && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  expect((await changed).status()).toBe(204);

  await openSpare(page, name);
  const changes = page.getByRole("region", { name: "Recent changes" });
  await expect(changes.getByText("Used 1 · 1 left", { exact: true })).toBeVisible();
  await expect(changes.getByText("Ada", { exact: true }).first()).toBeVisible();
  const history = ownerRows(
    machines,
    (uuid) =>
      `select ${uuid("supply_id")} as supply_id, kind, previous_count, on_hand
       from printer_supply_movements order by supply_revision`,
  ) as Array<{ supply_id: string; kind: string; previous_count: number; on_hand: number }>;
  const historyForSpare = history
    .filter(({ supply_id }) => supply_id === spare.replaceAll("-", ""))
    .map(({ kind, previous_count, on_hand }) => ({ kind, previous_count, on_hand }));
  expect(historyForSpare).toEqual([
    { kind: "opening", previous_count: 0, on_hand: 2 },
    { kind: "use", previous_count: 2, on_hand: 1 },
  ]);

  await openSupplies(page);
  const filter = page.getByRole("group", { name: "Inventory filter" });
  await filter.getByRole("button", { name: /^Needs reorder/ }).click();
  await expect(spareRow(page, name)).toBeVisible();
});

test("an individual part opens with the keyboard and keeps its history after retirement", async ({ page }) => {
  const name = "Spare hardened nozzle";
  const added = await page.request.post("/api/printers/parts", {
    data: { details: { name, kind: "nozzle", code: "SPARE-1" }, place: { kind: "holding" } },
  });
  expect(added.status()).toBe(201);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/printers/parts");
  const row = page.getByRole("button", { name: /Spare hardened nozzle.*Holding.*SPARE-1/ });
  await row.focus();
  await row.press("Enter");
  await expect(page.getByRole("heading", { name, level: 1 })).toBeFocused();
  await expect(page.getByRole("region", { name: "Where it is" }).getByText("Holding", { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 768, height: 1024 });
  await page.getByRole("button", { name: "Move", exact: true }).press("Enter");
  await expect(page.getByRole("heading", { name: "Move this part" })).toBeFocused();
  await page.getByRole("button", { name: /^Retire it/ }).press("Enter");
  await page.getByRole("button", { name: "Retire part" }).press("Enter");

  await page.setViewportSize({ width: 1440, height: 900 });
  const history = page.getByRole("region", { name: "History" });
  await expect(history.getByText("Retired", { exact: true })).toBeVisible();
  await expect(history.getByText("Added · Holding", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Move", exact: true })).toHaveCount(0);
  const back = page.getByRole("button", { name: "Parts & supplies" });
  await back.press("Enter");
  await expect(page.getByRole("button", { name: /Spare hardened nozzle.*Retired.*SPARE-1/ })).toBeFocused();
});

test("a reviewed replacement moves both parts and records where each went", async ({ page }) => {
  const printer = "Replacement fixture";
  const created = await page.request.post("/api/printers", {
    data: { name: printer, address: "127.0.0.1:9090", token: "idle-token", model: "snapmaker-u1" },
  });
  expect(created.status()).toBe(201);
  const fleet = await page.request.get("/api/printers");
  await expect(fleet).toBeOK();
  const saved = ((await fleet.json()) as { id: string; name: string }[]).find(({ name }) => name === printer);
  if (!saved) throw new Error("The replacement fixture printer was not saved");

  const place = { kind: "printer", printer_id: saved.id, position: "Left toolhead" };
  const old = "Fitted nozzle";
  const next = "Replacement nozzle";
  for (const [name, destination] of [
    [old, place],
    [next, { kind: "holding" }],
  ] as const) {
    const added = await page.request.post("/api/printers/parts", {
      data: { details: { name, kind: "nozzle" }, place: destination },
    });
    expect(added.status()).toBe(201);
  }

  await page.goto("/printers/parts");
  await page.getByRole("button", { name: /^Replacement nozzle/ }).click();
  await page.getByRole("button", { name: "Move", exact: true }).click();
  await page.getByRole("button", { name: /Replacement fixture.*Left toolhead.*Fitted nozzle/ }).click();
  await expect(page.getByText("Fitted nozzle will return to Holding.")).toBeVisible();
  await page.getByRole("button", { name: "Move part" }).click();
  const history = page.getByRole("region", { name: "History" });
  await expect(history.getByText("Holding → Replacement fixture · Left toolhead")).toBeVisible();
  await page.getByRole("button", { name: "Parts & supplies" }).click();
  await page.getByRole("button", { name: /Fitted nozzle.*Holding/ }).click();
  await expect(history.getByText("Replacement fixture · Left toolhead → Holding")).toBeVisible();
});
