import { expect, test } from "bun:test";
import { waitFor, within } from "@testing-library/dom";
import { input, list, listUrl, missing, mount, nozzle } from "./fixture";
import { click, order, ordersUrl, refused } from "./invoice-fixture";

const receiveUrl = `${ordersUrl}/${order.id}/receive`;
const orderNumber = "BL-20731";
type Screen = ReturnType<typeof mount>["screen"];

async function openReceipt(screen: Screen) {
  const card = within(await screen.findByRole("article", { name: orderNumber }));
  await waitFor(() => expect(card.getByRole("button", { name: "Receive parts" }).hasAttribute("disabled")).toBe(false));
  await click(card, "Receive parts");
  return within(await screen.findByRole("listitem", { name: nozzle.name }));
}

test("receipts can be entered in installments and finished orders leave the list", async () => {
  const receipts: RequestInit[] = [];
  const { screen } = mount((url, init) => {
    if (url === listUrl) return list();
    if (url === receiveUrl) {
      receipts.push(init);
      return new Response(null, { status: 204 });
    }
    if (url !== ordersUrl) return missing();
    const current = {
      ...order,
      revision: order.revision + receipts.length,
      lines: [...order.lines.map((line) => (line.index === 1 ? { ...line, received: receipts.length } : line))],
    };
    return Response.json({ orders: receipts.length === 2 ? [] : [current] });
  });
  await click(screen, "On order");
  const first = await openReceipt(screen);
  expect(screen.queryByRole("listitem", { name: "Lubricant" })).toBeNull();
  expect(screen.getByRole("button", { name: "Save receipt" }).hasAttribute("disabled")).toBe(true);
  input(first, "Arrived now", "1");
  await click(screen, "Save receipt");
  const second = await openReceipt(screen);
  input(second, "Arrived now", "3");
  await waitFor(() => expect(second.getByLabelText("Arrived now").getAttribute("aria-invalid")).toBe("true"));
  input(second, "Arrived now", "2");
  await click(screen, "Save receipt");
  await waitFor(() => expect(screen.queryByRole("article", { name: orderNumber })).toBeNull());
  expect(receipts.map((request) => request.body)).toEqual([
    JSON.stringify({ revision: order.revision, lines: [{ index: 1, quantity: 1 }] }),
    JSON.stringify({ revision: order.revision + 1, lines: [{ index: 1, quantity: 2 }] }),
  ]);
});

test("a stale receipt requires reload and does not reuse the old draft", async () => {
  const reloaded = Promise.withResolvers<Response>();
  let revision = order.revision;
  const { screen } = mount((url) => {
    if (url === listUrl) return list();
    if (url === ordersUrl) return revision === order.revision ? Response.json({ orders: [order] }) : reloaded.promise;
    if (url === receiveUrl) {
      revision += 1;
      return refused(409);
    }
    return missing();
  });
  await click(screen, "On order");
  const receipt = await openReceipt(screen);
  input(receipt, "Arrived now", "1");
  await click(screen, "Save receipt");
  const warning = await screen.findByRole("alert");
  expect(warning.getAttribute("data-error")).toBe("stale");
  expect(screen.getByRole("button", { name: "Receive parts" }).hasAttribute("disabled")).toBe(true);
  await click(within(warning), "Reload orders");
  expect(screen.getByRole("button", { name: "Receive parts" }).hasAttribute("disabled")).toBe(true);
  reloaded.resolve(Response.json({ orders: [{ ...order, revision }] }));
  const next = await openReceipt(screen);
  expect(next.getByLabelText("Arrived now")).toHaveProperty("value", "0");
  await click(screen, "Cancel");
  await screen.findByRole("article", { name: orderNumber });
});

test("loading orders can be retried and a receipt retry keeps the revision and quantities", async () => {
  let readingFailed = false;
  const bodies: (BodyInit | null | undefined)[] = [];
  const { screen } = mount((url, init) => {
    if (url === listUrl) return list();
    if (url === ordersUrl) {
      if (readingFailed) return Response.json({ orders: [order] });
      readingFailed = true;
      return refused(503);
    }
    if (url !== receiveUrl) return missing();
    bodies.push(init.body);
    return bodies.length === 1 ? Promise.reject(new Error("network unavailable")) : refused(409);
  });
  await click(screen, "On order");
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("load_failed");
  await click(screen, "Try again");
  const entry = await openReceipt(screen);
  input(entry, "Arrived now", "1");
  await click(screen, "Save receipt");
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("save_failed");
  await click(screen, "Try again");
  await waitFor(() => expect(screen.getByRole("alert").getAttribute("data-error")).toBe("stale"));
  expect(bodies).toEqual([
    JSON.stringify({ revision: order.revision, lines: [{ index: 1, quantity: 1 }] }),
    JSON.stringify({ revision: order.revision, lines: [{ index: 1, quantity: 1 }] }),
  ]);
});
