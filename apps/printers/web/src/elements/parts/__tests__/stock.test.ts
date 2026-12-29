import { expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import type { Movement, StockKind } from "../../../fleet-data/parts-wire";
import { detail, input, itemUrl, list, listUrl, missing, mount, nozzle, openForm, openItem, opening } from "./fixture";

const stockUrl = `${itemUrl}/stock`;
const cases: readonly [kind: StockKind, action: string, label: string, quantity: number, count: number][] = [
  ["use", "Used", "How many were used", 2, 1],
  ["receipt", "Received", "How many were received", 2, 5],
  ["return", "Returned", "How many were returned", 1, 4],
  ["correction", "Correct", "New on-hand count", 0, 0],
];

test.each(cases)(
  "a %s previews, saves and displays the resulting stock count and history",
  async (kind, action, label, quantity, count) => {
    let item = nozzle;
    let history = [opening];
    const { screen } = mount((url, init) => {
      if (url === listUrl) return list([item]);
      if (url === itemUrl) return detail(item, history);
      if (url !== stockUrl || init.method !== "POST") return missing();
      expect(JSON.parse(String(init.body))).toEqual({ revision: 7, kind, quantity, note: "Counted at bench" });
      item = { ...item, on_hand: count, revision: 8 };
      const move: Movement = {
        ...opening,
        id: "movement",
        kind,
        previous_count: 3,
        on_hand: count,
        note: "Counted at bench",
      };
      history = [move, opening];
      return new Response(null, { status: 204 });
    });
    await openItem(screen);
    const form = await openForm(screen, "Change count");
    fireEvent.click(form.getByRole("button", { name: action }));
    await form.findByRole("button", { name: action, pressed: true });
    input(form, label, String(quantity));
    expect((await form.findByRole("status")).dataset["count"]).toBe(String(count));
    input(form, "Note (optional)", "Counted at bench");
    fireEvent.click(form.getByRole("button", { name: "Save" }));
    const stock = within(await screen.findByRole("region", { name: "Stock" }));
    await stock.findByText(String(count), { exact: true });
    const recent = within(screen.getByRole("region", { name: "Recent changes" }));
    expect(recent.getAllByRole("listitem").map((row) => row.dataset["movement"])).toEqual([kind, "opening"]);
    expect(recent.getByText("Counted at bench", { exact: true })).not.toBeNull();
  },
);

test("using more than is on hand flags the field and cannot be saved", async () => {
  const { screen } = mount((url) => {
    if (url === listUrl) return list();
    if (url === itemUrl) return detail();
    return missing();
  });
  await openItem(screen);
  const form = await openForm(screen, "Change count");
  input(form, "How many were used", "4");
  expect((await form.findByRole("alert")).dataset["error"]).toBe("underflow");
  expect(form.getByRole("spinbutton", { name: "How many were used" }).getAttribute("aria-invalid")).toBe("true");
  expect(form.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);
  input(form, "How many were used", "3");
  expect((await form.findByRole("status")).dataset["count"]).toBe("0");
  expect(form.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(false);
});

test("a stock change cannot stay open when its item is gone", async () => {
  let removed = false;
  const { screen } = mount((url) => {
    if (url === listUrl) return list(removed ? [] : undefined);
    if (url === itemUrl) return removed ? missing() : detail();
    if (url === stockUrl) removed = true;
    return missing();
  });
  await openItem(screen);
  const form = await openForm(screen, "Change count");
  input(form, "How many were used", "1");
  await form.findByRole("status");
  fireEvent.click(form.getByRole("button", { name: "Save" }));
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("missing");
  expect(screen.queryByRole("form")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Parts & supplies" }));
  await screen.findByRole("heading", { name: "No items yet" });
});

test("a server quantity refusal leaves the edit open with a way to read the current stock", async () => {
  let item = nozzle;
  const { screen } = mount((url) => {
    if (url === listUrl) return list([item]);
    if (url === itemUrl) return detail(item);
    if (url !== stockUrl) return missing();
    item = { ...item, on_hand: 1, revision: 8 };
    return Response.json({ code: "part_input", error: "Stock cannot go below zero" }, { status: 422 });
  });
  await openItem(screen);
  const form = await openForm(screen, "Change count");
  input(form, "How many were used", "2");
  await form.findByRole("status");
  fireEvent.click(form.getByRole("button", { name: "Save" }));
  expect((await form.findByRole("alert")).dataset["error"]).toBe("quantity");
  fireEvent.click(form.getByRole("button", { name: "Reload item" }));
  await within(await screen.findByRole("region", { name: "Stock" })).findByText("1", { exact: true });
});

test("a stale stock draft cannot overwrite a newer revision: reload, then review and make a new change", async () => {
  let item = nozzle;
  const reloaded = Promise.withResolvers<Response>();
  let changed = false;
  const { screen } = mount((url, init) => {
    if (url === listUrl) return list([item]);
    if (url === itemUrl) return item.revision === 8 ? reloaded.promise : detail(item);
    if (url !== stockUrl || init.method !== "POST") return missing();
    const body: unknown = JSON.parse(String(init.body));
    if (!changed) {
      expect(body).toEqual({ revision: 7, kind: "use", quantity: 2, note: null });
      item = { ...item, on_hand: 5, revision: 8 };
      changed = true;
      return new Response(null, { status: 409 });
    }
    expect(body).toEqual({ revision: 8, kind: "use", quantity: 1, note: null });
    item = { ...item, on_hand: 4, revision: 9 };
    return new Response(null, { status: 204 });
  });
  await openItem(screen);
  const draft = await openForm(screen, "Change count");
  input(draft, "How many were used", "2");
  await draft.findByRole("status");
  fireEvent.click(draft.getByRole("button", { name: "Save" }));
  const alert = await draft.findByRole("alert");
  expect(alert.dataset["error"]).toBe("conflict");
  expect(draft.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(within(alert).getByRole("button", { name: "Reload item" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Change count" }).hasAttribute("disabled")).toBe(true));
  reloaded.resolve(detail(item));
  const stock = within(await screen.findByRole("region", { name: "Stock" }));
  await stock.findByText("5", { exact: true });
  const next = await openForm(screen, "Change count");
  const quantity = next.getByRole("spinbutton", { name: "How many were used" });
  expect(quantity).toHaveProperty("value", "");
  input(next, "How many were used", "1");
  expect((await next.findByRole("status")).dataset["count"]).toBe("4");
  fireEvent.click(next.getByRole("button", { name: "Save" }));
  await within(await screen.findByRole("region", { name: "Stock" })).findByText("4", { exact: true });
  expect((await screen.findByRole("status")).dataset["result"]).toBe("saved");
});
