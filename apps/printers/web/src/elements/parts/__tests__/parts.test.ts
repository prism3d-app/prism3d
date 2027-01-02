import { expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import type { Item } from "../../../fleet-data/parts-wire";
import {
  admin,
  detail,
  input,
  itemUrl,
  list,
  listUrl,
  missing,
  mount,
  mountParts,
  nozzle,
  openForm,
  openItem,
  opening,
  partsUrl,
  user,
} from "./fixture";

test("the inventory distinguishes loading and a failed read from an empty list, and retries in place", async () => {
  const request = Promise.withResolvers<Response>();
  let online = false;
  const { screen } = mount((url) => (url === listUrl ? (online ? list([]) : request.promise) : missing()));
  await screen.findByText("Loading inventory…");
  expect(screen.queryByRole("region", { name: "Inventory" })).toBeNull();
  request.resolve(new Response(null, { status: 503 }));
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("load_failed");
  online = true;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("region", { name: "Inventory" });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("button", { name: "Add item" }).hasAttribute("disabled")).toBe(false);
});

test("Needs attention includes the threshold and excludes zero stock without a threshold", async () => {
  const grease = {
    ...nozzle,
    id: "grease",
    name: "Grease",
    compatibility: { kind: "universal" } as const,
    on_hand: 0,
    reorder_level: null,
  };
  const clips = { ...nozzle, id: "clips", name: "Cable clips", on_hand: 6, reorder_level: 5 };
  const { screen } = mountParts((url) => (url === partsUrl ? Response.json([]) : list([nozzle, grease, clips])));
  const filter = await screen.findByRole("group", { name: "Inventory section" });
  const group = within(filter);
  const needs = await group.findByRole("button", { name: "Needs attention · 1" });
  expect(group.getByRole("button", { name: "Parts", pressed: true })).not.toBeNull();
  fireEvent.click(needs);
  const inventory = within(await screen.findByRole("region", { name: "Inventory" }));
  expect(screen.getByRole("button", { name: "Needs attention · 1", pressed: true })).not.toBeNull();
  expect(inventory.getAllByRole("listitem")).toHaveLength(1);
  expect(inventory.getByText(nozzle.name, { exact: true })).not.toBeNull();
  fireEvent.click(group.getByRole("button", { name: "Supplies" }));
  await waitFor(() => expect(inventory.getAllByRole("listitem")).toHaveLength(3));
  expect(inventory.getByRole("button", { name: /^Grease Any printer/ })).not.toBeNull();
});

test("the reorder filter explains an empty result without hiding the overall stock", async () => {
  const { screen } = mount(() => list([{ ...nozzle, on_hand: 4, reorder_level: 3 }]));
  await screen.findByRole("region", { name: "Inventory" });
  fireEvent.click(await screen.findByRole("button", { name: "Needs attention · 0" }));
  expect((await screen.findByRole("status")).dataset["result"]).toBe("no_reorder");
  expect(screen.queryByText(nozzle.name, { exact: true })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Supplies" }));
  await screen.findByText(nozzle.name, { exact: true });
});

test("Needs attention does not report zero while supplies are unavailable and can retry", async () => {
  let available = false;
  const { screen } = mountParts((url) => {
    if (url === partsUrl) return Response.json([]);
    return available ? list() : new Response(null, { status: 503 });
  });
  await screen.findByRole("heading", { name: "No parts yet" });
  fireEvent.click(screen.getByRole("button", { name: "Needs attention" }));
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("load_failed");
  expect(screen.queryByRole("button", { name: "Needs attention · 0" })).toBeNull();
  available = true;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("button", { name: "Needs attention · 1", pressed: true });
  await within(screen.getByRole("region", { name: "Inventory" })).findByText(nozzle.name);
});

test.each([user, admin])(
  "a verified $access.role adds a custom item using only a name and zero count",
  async (session) => {
    const clips = {
      ...nozzle,
      id: "clips",
      name: "Cable clips",
      on_hand: 0,
      revision: 1,
      location: null,
      compatibility: { kind: "unknown" } as const,
      reorder_level: null,
    };
    let created = false;
    const { screen } = mount((url, init) => {
      if (url === listUrl && init.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({
          name: "Cable clips",
          category: null,
          on_hand: 0,
          compatibility: { kind: "unknown" },
          unit: null,
          part_number: null,
          location: null,
          seller: null,
          reorder_level: null,
          last_paid: null,
        });
        created = true;
        return Response.json({ id: "clips" }, { status: 201 });
      }
      if (url === listUrl) return list(created ? [clips] : []);
      if (url === `${listUrl}/clips`) return detail(clips, [{ ...opening, on_hand: 0 }]);
      return missing();
    }, session);
    const form = await openForm(screen, "Add item");
    input(form, "Name", "Cable clips");
    input(form, "On hand", "0");
    fireEvent.click(form.getByRole("button", { name: "Add item" }));
    const stock = within(await screen.findByRole("region", { name: "Stock" }));
    expect(stock.getByText("0", { exact: true })).not.toBeNull();
    const history = within(screen.getByRole("region", { name: "Recent changes" }));
    expect(history.getByRole("listitem").dataset["movement"]).toBe("opening");
    const itemDetails = within(screen.getByRole("region", { name: "Details" }));
    expect(itemDetails.queryByText("Bin 4", { exact: true })).toBeNull();
  },
);

test("detail shows exact model names, storage location and attributed stock history without profile IDs", async () => {
  const unknown = {
    ...opening,
    id: "check",
    kind: "correction" as const,
    author_id: "opaque-profile-3",
    note: "Checked bin",
  };
  const { screen } = mount((url) => {
    if (url === listUrl) return list();
    if (url === itemUrl) return detail(nozzle, [unknown, opening]);
    if (url === "/api/people/opaque-profile-2/name") return Response.json({ name: "Ada" });
    if (url === "/api/people/opaque-profile-3/name") throw new Error("Name service unavailable");
    return missing();
  });
  await openItem(screen);
  const facts = within(screen.getByRole("region", { name: "Details" }));
  expect(facts.getByText("Prusa MK4S, CORE One", { exact: true })).not.toBeNull();
  expect(facts.getByText("Bin 4", { exact: true })).not.toBeNull();
  const history = within(screen.getByRole("region", { name: "Recent changes" }));
  await history.findByText("Ada", { exact: true });
  expect(history.getByText("Unknown profile", { exact: true })).not.toBeNull();
  expect(history.getByText("Checked bin", { exact: true })).not.toBeNull();
  expect(history.getAllByRole("listitem").map((row) => row.dataset["movement"])).toEqual(["correction", "opening"]);
  expect(history.queryByText("opaque-profile-3", { exact: true })).toBeNull();
});

test("retrying a failed item read opens its stock and history", async () => {
  let available = false;
  const { screen } = mount((url) => {
    if (url === listUrl) return list();
    if (url !== itemUrl) return missing();
    return available ? detail(nozzle, []) : new Response(null, { status: 503 });
  });
  fireEvent.click(await screen.findByRole("button", { name: /^Nextruder nozzle\b/ }));
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("load_failed");
  expect(screen.queryByRole("button", { name: "Change count" })).toBeNull();
  available = true;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  const history = within(await screen.findByRole("region", { name: "Recent changes" }));
  expect(history.getByRole("status").dataset["result"]).toBe("empty_history");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("editing saves multiple model IDs and exact cost without treating on hand as a detail edit", async () => {
  const universal = { ...nozzle, compatibility: { kind: "universal" } as const };
  let item: Item = universal;
  const { screen } = mount((url, init) => {
    if (url === listUrl) return list([item]);
    if (url !== itemUrl) return missing();
    if (init.method !== "PUT") return detail(item);
    expect(JSON.parse(String(init.body))).toEqual({
      revision: 7,
      name: nozzle.name,
      category: "cleaning",
      unit: "Box",
      part_number: "FR-20",
      seller: "Example seller",
      location: "Shelf C",
      reorder_level: 0,
      compatibility: { kind: "models", models: ["mk4s", "core-one"] },
      last_paid: { currency: "EUR", amount: "14.900001" },
    });
    item = {
      ...nozzle,
      category: "cleaning",
      location: "Shelf C",
      last_paid: { currency: "EUR", amount: "14.900001" },
    };
    return new Response(null, { status: 204 });
  });
  await openItem(screen);
  const form = await openForm(screen, "Edit item");
  expect(form.queryByLabelText("On hand")).toBeNull();
  fireEvent.change(form.getByLabelText("Category (optional)"), { target: { value: "cleaning" } });
  fireEvent.change(form.getByLabelText("Fits"), { target: { value: "models" } });
  fireEvent.click(await form.findByRole("checkbox", { name: "Prusa MK4S" }));
  fireEvent.click(form.getByRole("checkbox", { name: "CORE One" }));
  input(form, "Shelf or bin (optional)", "Shelf C");
  input(form, "Unit (optional)", "Box");
  input(form, "Part number (optional)", "FR-20");
  input(form, "Purchased from (optional)", "Example seller");
  input(form, "Reorder at (optional)", "0");
  input(form, "Last paid (optional)", "eur 14.900001");
  fireEvent.click(form.getByRole("button", { name: "Save changes" }));
  const facts = within(await screen.findByRole("region", { name: "Details" }));
  await facts.findByText("Shelf C", { exact: true });
  expect(facts.getByText("EUR 14.900001", { exact: true })).not.toBeNull();
  expect(facts.getByText("Cleaning", { exact: true })).not.toBeNull();
});

test("a refused detail save can retry without losing the draft", async () => {
  let online = false;
  let item = nozzle;
  const { screen } = mount((url, init) => {
    if (url === listUrl) return list([item]);
    if (url !== itemUrl) return missing();
    if (init.method !== "PUT") return detail(item);
    if (!online) return new Response(null, { status: 503 });
    expect(JSON.parse(String(init.body)).location).toBe("Shelf C");
    item = { ...item, location: "Shelf C", revision: 8 };
    return new Response(null, { status: 204 });
  });
  await openItem(screen);
  const form = await openForm(screen, "Edit item");
  input(form, "Shelf or bin (optional)", "Shelf C");
  fireEvent.click(form.getByRole("button", { name: "Save changes" }));
  expect((await form.findByRole("alert")).dataset["error"]).toBe("save_failed");
  online = true;
  fireEvent.click(form.getByRole("button", { name: "Try again" }));
  await within(await screen.findByRole("region", { name: "Details" })).findByText("Shelf C", { exact: true });
});

test("losing access detaches an unfinished item read and hides the old inventory", async () => {
  const delayed = Promise.withResolvers<Response>();
  const begun = Promise.withResolvers<AbortSignal | null | undefined>();
  const { screen, runtime } = mount((url, init) => {
    if (url === listUrl) return list();
    if (url !== itemUrl) return missing();
    begun.resolve(init.signal);
    return delayed.promise;
  });
  fireEvent.click(await screen.findByRole("button", { name: /^Nextruder nozzle\b/ }));
  const signal = await begun.promise;
  runtime.setSession(null);
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("no_access");
  expect(signal?.aborted).toBe(true);
  delayed.resolve(detail());
  expect(screen.queryByRole("region", { name: "Stock" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Add item" })).toBeNull();
});
