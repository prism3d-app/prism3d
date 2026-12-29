import { expect, test } from "@playwright/test";
import { joinWorkshop } from "./owner-passkey";
import { openInvoiceReview, openOrders, seedInvoicePart } from "./printer-parts-invoice-flow";
import { partCounts } from "./printers-parts-flow";
import { signIn } from "./sign-in";

test("a Workshop User can cancel a mixed invoice or confirm it without receiving stock", async ({ page, browser }) => {
  await signIn(page);
  const item = await seedInvoicePart(page);
  const order = "us-workshop-review-fixture";
  const user = await browser.newPage({
    baseURL: new URL(page.url()).origin,
    viewport: { width: 390, height: 844 },
  });
  try {
    await joinWorkshop(page, user, "Parts reviewer", "/printers/parts");
    await openInvoiceReview(user, order);
    await expect(user.getByText("PLA Basic", { exact: false })).toBeVisible();
    await expect(user.getByText(/Shipping fee/)).toBeVisible();
    await expect(user.getByText(order, { exact: true })).toBeVisible();
    expect(await partCounts(user, item)).toMatchObject({ on_hand: 2 });
    await user.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(user.getByRole("heading", { name: "Parts & supplies", level: 1 })).toBeVisible();
    expect(await openOrders(user)).not.toContainEqual(expect.objectContaining({ order_number: order }));

    await openInvoiceReview(user, order);
    const grease = user.getByRole("article", { name: "Lubricant Grease 3-pack", exact: true });
    await grease.getByRole("button", { name: "Skip", exact: true }).click();
    await user.getByRole("button", { name: "Continue", exact: true }).click();
    await user.getByRole("button", { name: "Still on order", exact: true }).click();
    await user.getByRole("button", { name: "Confirm purchase", exact: true }).click();
    await expect(user.getByRole("heading", { name: "Parts & supplies", level: 1 })).toBeVisible();
  } finally {
    await user.context().close();
  }
  expect((await openOrders(page)).find(({ order_number }) => order_number === order)?.lines).toEqual([
    expect.objectContaining({ item_id: item, ordered: 3, received: 0 }),
  ]);
  expect(await partCounts(page, item)).toMatchObject({ on_hand: 2 });
});
