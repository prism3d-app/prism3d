import { expect, type Locator, type Page, type Route } from "@playwright/test";

const INVOICE = "/filament/invoice";
const INVOICE_REVIEW = "/api/filament/invoices/review";
const SPOOL_LIST = "/filament/spools";
const PLACES = "/filament/places";
const SHELF_NAME = "Matte shelf";
const STOCK = [
  { color: "Ocean", grams: 450, column: 1, row: 1 },
  { color: "Pine", grams: 785, column: 2, row: 1 },
  { color: "Tangerine", grams: 920, column: 1, row: 2 },
] as const;

const ORDER_NUMBER = "US0001042";
// An invented order in the format the built-in Bambu Lab parser reads. Two
// lines keep the match, excluded item and order totals readable in one crop.
const ORDER_EMAIL = {
  name: "workshop-order.eml",
  mimeType: "message/rfc822",
  buffer: Buffer.from(
    [
      "Date: Sun, 13 Dec 2026 16:03:00 +0000",
      "From: Bambu Lab <noreply@notify.bambulab.com>",
      "To: workshop@example.test",
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=UTF-8",
      `Subject: Your order ${ORDER_NUMBER} is confirmed`,
      "",
      "Order Summary",
      "PLA Basic x 3",
      "Red (10200) / Refill / 1 kg",
      "Filament Bulk Sale -$5.00",
      "$39.97",
      "$44.97",
      "Hardened Steel Nozzle x 1",
      "0.4mm",
      "$14.99",
      "Subtotal",
      "$54.96",
      "Bambu Lab US",
      "",
    ].join("\r\n"),
  ),
};

/** Leave the synthetic purchase in the real review, without adding any stock. */
export async function prepareFilamentInvoice(page: Page): Promise<Locator> {
  await page.setViewportSize({ width: 1066, height: 800 });
  await page.goto(INVOICE);
  const review = page.locator("filament-invoice");
  const pick = review.getByLabel("Choose file", { exact: true });

  // Fail closed if the fixture ever stops parsing; don't send it to an AI reader.
  const aiRead = /\/api\/ai\/invoices\/read(?:\?|$)/;
  const blockAi = (route: Route) => route.abort();
  await page.route(aiRead, blockAi);
  try {
    const [parsed] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === INVOICE_REVIEW),
      pick.setInputFiles(ORDER_EMAIL),
    ]);
    expect(parsed.status()).toBe(200);
    expect(await parsed.json()).toMatchObject({
      vendor: "bambu_lab",
      order: { seller: "Bambu Lab", order_number: ORDER_NUMBER, bought_on: "2026-12-13", currency: "USD" },
      lines: [{ match: { kind: "matched" } }, { match: { kind: "not_filament" } }],
      spools: 3,
      repeat: null,
    });

    await expect(review.getByRole("heading", { name: "Review purchase", level: 1 })).toBeVisible();
    await expect(review.getByRole("heading", { name: `Bambu Lab parser · No AI · ${ORDER_EMAIL.name}` })).toBeVisible();
    await expect(review.getByRole("article")).toHaveCount(2);
    const details = review.getByRole("region", { name: "Order details", exact: true });
    await expect(details.getByText(ORDER_NUMBER, { exact: true })).toBeVisible();
    const summary = review.getByRole("region", { name: "Import summary", exact: true });
    await expect(summary.getByText("USD 39.97", { exact: true })).toBeVisible();
    await expect(summary.getByRole("button", { name: "Choose arrival" })).toBeEnabled();
  } finally {
    await page.unroute(aiRead, blockAi);
  }
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);
  return review;
}

async function addShelf(page: Page): Promise<string> {
  const added = await page.request.post(`/api${PLACES}`, {
    data: { name: SHELF_NAME, kind: "shelf", columns: 2, rows: 2 },
  });
  expect(added.status()).toBe(201);
  const body: unknown = await added.json();
  if (!body || typeof body !== "object" || !("code" in body) || typeof body.code !== "string") {
    throw new Error("The capture shelf did not return a place code");
  }
  return body.code;
}

async function placeMatteStock(page: Page, place: string) {
  const matte = page.getByRole("region", { name: "Workshop Matte", exact: true });
  // Keep the real spool codes in requests and links; resolve only the three
  // seeded Matte spools, not the unrelated Help label or any other stock.
  const placements = await Promise.all(
    STOCK.map(async (spot) => {
      const href = await matte.getByRole("link", { name: spot.color, exact: true }).getAttribute("href");
      if (!href || !/^\/filament\/spools\/[A-Z2-9]{5}$/.test(href)) {
        throw new Error(`Expected a spool link for Workshop Matte ${spot.color}`);
      }
      return { ...spot, href };
    }),
  );
  for (const { column, row, href } of placements) {
    const moved = await page.request.put(`/api${href}/place`, { data: { place, column, row } });
    await expect(moved).toBeOK();
  }
  return placements;
}

/** Show one organized shelf on the actual Places page, without printer telemetry in the crop. */
export async function prepareFilamentPlaces(page: Page): Promise<Locator> {
  const cancelReview = page.locator("filament-invoice").getByRole("link", { name: "Cancel", exact: true });
  if (await cancelReview.isVisible()) await cancelReview.click();

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(SPOOL_LIST);
  const place = await addShelf(page);
  const placements = await placeMatteStock(page, place);

  await page.goto(PLACES);
  // Keep the shelf at its packaged two-column Places width once the seeded
  // sandbox printers have places, without relying on their holder names.
  const columns = page.locator("filament-places .filament-places-columns:not(.single)");
  const shelf = columns.getByRole("region", { name: SHELF_NAME, exact: true });
  await expect(shelf.getByRole("link", { name: SHELF_NAME, exact: true })).toHaveAttribute(
    "href",
    `${PLACES}/${place}`,
  );
  await page.addStyleTag({
    // Random spool codes are not needed to explain the shelf; keep the actual
    // names, weights, links and layout rather than replacing the Places response.
    content: `filament-places section[aria-label="${SHELF_NAME}"] .listed-code { display: none; }`,
  });
  await page.evaluate(() => document.fonts.ready);
  for (const { color, grams, column, row, href } of placements) {
    const spot = shelf.getByRole("region", { name: `Column ${column}, row ${row}`, exact: true });
    const chip = spot.locator(`a[href="${href}"]`);
    const detail = `Workshop Matte · ${grams} g`;
    await expect(chip).toHaveAccessibleName(`${color} ${detail}`);
    const weight = chip.getByText(detail, { exact: true });
    await expect(weight).toBeVisible();
    expect(await weight.evaluate((line) => line.scrollWidth <= line.clientWidth), `${color} weight fits`).toBe(true);
  }
  const empty = shelf.getByRole("region", { name: "Column 2, row 2", exact: true });
  await expect(empty.getByText("Empty", { exact: true })).toBeVisible();
  await page.mouse.move(0, 0);
  return shelf;
}
