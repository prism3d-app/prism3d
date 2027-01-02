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
  const filter = page.getByRole("group", { name: "Inventory section" });
  await filter.getByRole("button", { name: /^Needs attention · [1-9]/ }).click();
  await expect(spareRow(page, name)).toBeVisible();
});

test("supply categories can be set and cleared without changing stock", async ({ page }) => {
  const name = "Workshop cable clips";
  await openSupplies(page);
  await page.getByRole("button", { name: "Add item", exact: true }).click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  const category = page.getByRole("combobox", { name: "Category (optional)", exact: true });
  await category.selectOption({ label: "Cables and fasteners" });
  await page.getByLabel("On hand", { exact: true }).fill("4");
  await page.getByRole("button", { name: "Add item", exact: true }).click();
  const details = page.getByRole("region", { name: "Details" });
  await expect(details.getByText("Cables and fasteners", { exact: true })).toBeVisible();
  await openSpare(page, name);
  await page.getByRole("button", { name: "Edit item", exact: true }).click();
  await expect(category).toHaveValue("cables_and_fasteners");
  await category.selectOption({ label: "Not recorded" });
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(details.getByText("Cables and fasteners", { exact: true })).toHaveCount(0);
  await openSupplies(page);
  await expect(spareRow(page, name)).toContainText("4 on hand");
  await expect(spareRow(page, name)).not.toContainText("Cables and fasteners");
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

test("a reviewed replacement moves both parts and updates the open printer card", async ({ page }) => {
  const printer = "Replacement fixture";
  const created = await page.request.post("/api/printers", {
    data: { name: printer, address: "127.0.0.1:9090", token: "idle-token", model: "other-moonraker" },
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
    ["Second fitted nozzle", { ...place, position: "Right toolhead" }],
    [next, { kind: "holding" }],
  ] as const) {
    const added = await page.request.post("/api/printers/parts", {
      data: { details: { name, kind: "nozzle" }, place: destination },
    });
    expect(added.status()).toBe(201);
  }

  const fleetPage = await page.context().newPage();
  await fleetPage.setViewportSize({ width: 390, height: 844 });
  await fleetPage.goto("/");
  const fitted = fleetPage.getByRole("article", { name: printer }).getByRole("region", { name: "Fitted" });
  await expect(fitted.getByText("Nozzle · Left toolhead", { exact: true })).toBeVisible();
  await expect(fitted.getByText("Nozzle · Right toolhead", { exact: true })).toBeVisible();
  await expect(fitted.getByText(old, { exact: true })).toBeVisible();
  await expect(fitted.getByText("Second fitted nozzle", { exact: true })).toBeVisible();
  await expect(fitted.getByText("Not recorded", { exact: true })).toBeVisible();
  const layout = fleetPage.getByRole("group", { name: "Fleet view" });
  await layout.getByRole("button", { name: "Compact", exact: true }).click();
  await fleetPage.getByRole("button", { name: `Show details, ${printer}` }).click();
  await expect(fitted).toHaveCount(0);
  await layout.getByRole("button", { name: "Cards", exact: true }).click();
  await expect(fitted).toBeVisible();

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
  await fleetPage.setViewportSize({ width: 1440, height: 900 });
  await expect(fitted.getByText(next, { exact: true })).toBeVisible();
  await expect(fitted.getByText(old, { exact: true })).toHaveCount(0);
});

test("a plate can be changed from the fitted screen without operating the printer", async ({ page }) => {
  const name = "Fitted plate swap fixture";
  const created = await page.request.post("/api/printers", {
    data: { name, address: "127.0.0.1:9090", token: "idle-token", model: "other-moonraker" },
  });
  expect(created.status()).toBe(201);
  const saved = (await created.json()) as { id: string };
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const card = page.getByRole("article", { name });
  const opener = card.getByRole("button", { name: `Fitted parts for ${name}` });
  await opener.press("Enter");
  const empty = page.getByRole("region", { name: `Fitted · ${name}` });
  await expect(empty.getByText("Nozzle · Not recorded")).toBeVisible();
  await expect(empty.getByRole("button", { name: /^Plate · Not recorded/ })).toBeVisible();
  await empty.getByRole("button", { name: "Close" }).press("Enter");
  await expect(opener).toBeFocused();

  const parts = "/api/printers/parts";
  const add = async (name: string, shelf: string) => {
    const response = await page.request.post(parts, {
      data: { details: { name, kind: "plate" }, place: { kind: "shelf", name: shelf } },
    });
    expect(response.status()).toBe(201);
    return ((await response.json()) as { ids: string[] }).ids[0];
  };
  const textured = await add("Textured PEI", "Rack 2");
  const smooth = await add("Smooth PEI", "Rack 1");
  const position = { kind: "printer", printer_id: saved.id, position: "Build surface" };
  const fitted = await page.request.post(`${parts}/${textured}/moves`, {
    data: { revision: 1, destination: position },
  });
  expect(fitted.status()).toBe(204);

  await expect(card.getByText("Textured PEI", { exact: true })).toBeVisible();
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST") writes.push(new URL(request.url()).pathname);
  });
  await opener.press("Enter");
  await expect(page.getByRole("heading", { name: `Fitted · ${name}` })).toBeFocused();
  await expect(page.getByText(/Build surface · Chosen by Ada/)).toBeVisible();
  await page.getByRole("button", { name: /^Plate · Textured PEI/ }).press("Enter");
  await expect(page.getByRole("heading", { name: "Change the plate" })).toBeFocused();
  await page.getByRole("button", { name: /^Smooth PEI/ }).press("Enter");
  const receipt = page.getByRole("region", { name: "Plate changed" });
  await expect(receipt.getByText(`Smooth PEI is on ${name}. Textured PEI went back to Rack 2.`)).toBeVisible();
  expect(writes).toEqual([`${parts}/${smooth}/moves`]);

  await page.setViewportSize({ width: 1440, height: 900 });
  await receipt.getByRole("button", { name: `View ${name}` }).press("Enter");
  await expect(card.getByText("Smooth PEI", { exact: true })).toBeVisible();
  await expect(opener).toBeFocused();
  const returned = await page.request.get(`${parts}/${textured}`);
  await expect(returned).toBeOK();
  expect((await returned.json()).part.place).toEqual({ kind: "shelf", name: "Rack 2" });
});

test("the offline catalog adds individual parts and links a custom part without moving it", async ({ page }) => {
  const custom = "Nozzle kept in my bench";
  const seed = await page.request.post("/api/printers/parts", {
    data: {
      details: { name: custom, kind: "nozzle", fit: { kind: "universal" } },
      place: { kind: "shelf", name: "Bench bin" },
    },
  });
  expect(seed.status()).toBe(201);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/printers/parts");
  await page.getByRole("button", { name: "Add part", exact: true }).press("Enter");
  await page.getByRole("button", { name: /^A part from the catalog/ }).press("Enter");
  const search = page.getByRole("searchbox", { name: "Search the catalog" });
  await expect(search).toBeFocused();
  await search.fill("not a catalog part");
  await expect(page.getByRole("status").filter({ hasText: "No catalog parts match" })).toBeVisible();
  await search.fill("e3d unicorn 0.4");
  const result = page.getByRole("button", { name: /High Flow ObXidian Unicorn Nozzle/ });
  await result.press("Enter");
  const form = page.getByRole("form", { name: "Size and purchase" });
  await expect(form.getByRole("combobox", { name: "Size" })).toHaveCount(0);
  await form.getByRole("spinbutton", { name: "How many" }).fill("2");
  await form.getByLabel("Shelf or bin (optional)").fill("Catalog drawer");
  await form.getByLabel("Order number (optional)").fill("ORDER-22");
  await form.getByRole("button", { name: "Add part" }).press("Enter");
  await expect(page.getByText("2 parts added.")).toBeVisible();
  await expect(page.getByRole("region", { name: "Purchase" }).getByText("ORDER-22")).toBeVisible();
  await expect(page.getByRole("region", { name: "Details" }).getByText("300 °C")).toBeVisible();

  await page.getByRole("button", { name: "Parts & supplies" }).click();
  await expect(page.getByRole("button", { name: /High Flow ObXidian Unicorn Nozzle.*Catalog drawer/ })).toHaveCount(2);
  await page.getByRole("button", { name: /Nozzle kept in my bench/ }).click();
  await page.getByRole("button", { name: "Link to the catalog" }).click();
  await search.fill("e3d unicorn");
  await result.click();
  await page.getByRole("button", { name: "Link part" }).click();
  await expect(page.getByText("Linked to the catalog.")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: custom })).toBeVisible();
  await expect(page.getByRole("region", { name: "Where it is" }).getByText("Bench bin", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Unlink", exact: true }).click();
  await page.getByRole("button", { name: "Unlink part" }).click();
  await expect(page.getByText("Unlinked from the catalog.", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Details" }).getByText("Any printer")).toBeVisible();
});

test("a handmade part can be added from an empty catalog search without a purchase", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/printers/parts");
  await page.getByRole("button", { name: "Add part", exact: true }).press("Enter");
  await page.getByRole("button", { name: /^A part from the catalog/ }).press("Enter");
  await page.getByRole("searchbox").fill("unlisted handmade part");
  await expect(page.getByText(/No catalog parts match/)).toBeVisible();
  await page.getByRole("button", { name: /^It isn’t listed/ }).press("Enter");
  const form = page.getByRole("form", { name: "Add a custom part" });
  const name = form.getByLabel("Name", { exact: true });
  await expect(name).toBeFocused();
  await name.fill("Printed fan duct");
  await form.getByLabel("Kind").selectOption({ label: "Add-on" });
  await expect(form.getByText(/Hours on a printer/)).toBeVisible();
  await form.getByLabel("Fits").selectOption({ label: "Any printer" });
  await form.getByLabel("Shelf or bin (optional)").fill("Drawer 3");
  await form.getByLabel("Added on (optional)").fill("2020-02-29");
  await form.getByRole("button", { name: "Add part", exact: true }).press("Enter");
  await expect(page.getByText("Printed fan duct added.")).toBeVisible();
  const details = page.getByRole("region", { name: "Details" });
  await expect(details.getByText("Add-on", { exact: true })).toBeVisible();
  await expect(details.getByText("Any printer", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Where it is" }).getByText("Drawer 3", { exact: true })).toBeVisible();
  const purchase = page.getByRole("region", { name: "Purchase" });
  await expect(purchase.getByText("Not recorded", { exact: true })).toBeVisible();
  await expect(purchase.getByText(/^P-[0-9A-F-]{36}$/)).toBeVisible();
  await expect(page.getByRole("region", { name: "History" }).getByText(/2020-02-29 · Recorded/)).toBeVisible();
});
