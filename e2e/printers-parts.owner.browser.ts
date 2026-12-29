import { expect } from "@playwright/test";
import { machines, ownerRows } from "./owner-database";
import { test } from "./owner-session";
import { addSpare, openSpare, spareRow } from "./printers-parts-flow";

test("standalone Printers keeps stock and shows when a spare needs reordering", async ({ page }) => {
  const name = "Spare build plate";
  const spare = await addSpare(page, name);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Change count" }).click();
  await page.getByRole("button", { name: "Used", exact: true }).click();
  await page.getByLabel("How many were used", { exact: true }).fill("1");
  const changed = page.waitForResponse(
    (response) =>
      /^\/api\/printers\/parts\/[^/]+\/stock$/.test(new URL(response.url()).pathname) &&
      response.request().method() === "POST",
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
      `select ${uuid("part_id")} as part_id, kind, previous_count, on_hand from printer_part_movements order by part_revision`,
  ) as Array<{ part_id: string; kind: string; previous_count: number; on_hand: number }>;
  const historyForSpare = history
    .filter(({ part_id }) => part_id === spare.replaceAll("-", ""))
    .map(({ kind, previous_count, on_hand }) => ({ kind, previous_count, on_hand }));
  expect(historyForSpare).toEqual([
    { kind: "opening", previous_count: 0, on_hand: 2 },
    { kind: "use", previous_count: 2, on_hand: 1 },
  ]);

  await page.goto("/printers/parts");
  const filter = page.getByRole("group", { name: "Inventory filter" });
  await filter.getByRole("button", { name: /^Needs reorder/ }).click();
  await expect(spareRow(page, name)).toBeVisible();
});
