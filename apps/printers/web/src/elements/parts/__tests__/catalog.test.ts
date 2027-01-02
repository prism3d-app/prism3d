import { expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import type { IndividualDetail, ListedPart } from "../individual-api";
import { input, list, listUrl, missing, mountParts, partsUrl, unknownWear, user } from "./fixture";

const single = "e3d-unicorn-hf-obxidian";
const singleName = /High Flow ObXidian Unicorn Nozzle/;
const initial: ListedPart = {
  id: "nozzle",
  revision: 1,
  worn: false,
  place: { kind: "shelf", name: "Bin 3" },
  return_shelf: "Bin 3",
  wear: unknownWear,
  details: {
    name: "Workshop nozzle",
    kind: "nozzle",
    code: "NOZZLE-3",
    catalog_entry: null,
    catalog_size: null,
    added_on: null,
    purchase: null,
    fit: { kind: "universal" },
  },
};

function event(part: ListedPart, catalog_change: IndividualDetail["history"][number]["catalog_change"] = null) {
  return {
    part_revision: part.revision,
    previous_place: catalog_change ? part.place : null,
    destination: part.place,
    catalog_change,
    logged_at: catalog_change ? "2027-01-02T10:00:00Z" : "2027-01-01T10:00:00Z",
    actor: { kind: "person", profile_id: user.access.profile } as const,
  };
}

type Screen = ReturnType<typeof mountParts>["screen"];

async function click(screen: Screen, name: string | RegExp) {
  const button = await screen.findByRole("button", { name });
  await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
  fireEvent.click(button);
}

async function search(screen: Screen, query: string) {
  await click(screen, "Add part");
  await click(screen, /^A part from the catalog/);
  const field = await screen.findByRole("searchbox", { name: "Search the catalog" });
  fireEvent.input(field, { target: { value: query } });
}

test("offline search has a useful no-result state and can recover with brand, kind and size", async () => {
  const requests: string[] = [];
  const { screen, node } = mountParts((url) => {
    requests.push(url);
    return url === listUrl ? list([]) : Response.json([]);
  });
  await search(screen, "unlisted model 99999");
  const status = within(await screen.findByRole("status"));
  expect(status.getByText("0 parts")).not.toBeNull();
  expect(status.getByText(/No catalog parts match/)).not.toBeNull();
  expect(screen.getByRole("button", { name: /^It isn’t listed/ })).not.toBeNull();
  const field = screen.getByRole("searchbox");
  expect(node.ownerDocument.activeElement).toBe(field);
  fireEvent.input(field, { target: { value: "e3d unicorn nozzle 0,4" } });
  await screen.findByRole("button", { name: singleName });
  expect(requests.sort()).toEqual([partsUrl, listUrl].sort());
});

test("kind and brand work independently and together, and only valid brands survive a kind change", async () => {
  const { screen } = mountParts(() => Response.json([]));
  await search(screen, "");
  const kind = within(screen.getByRole("group", { name: "Kind" }));
  const brand = within(screen.getByRole("group", { name: "Brand" }));
  expect(kind.getByRole("button", { name: "All", pressed: true })).not.toBeNull();
  expect(brand.getByRole("button", { name: "All", pressed: true })).not.toBeNull();

  await click(brand, "Wham Bam");
  await screen.findByText("3 parts");
  expect(kind.getByRole("button", { name: "All", pressed: true })).not.toBeNull();
  await click(kind, "Plate");
  expect(await brand.findByRole("button", { name: "Wham Bam", pressed: true })).not.toBeNull();
  await click(kind, "Nozzle");
  expect(await brand.findByRole("button", { name: "All", pressed: true })).not.toBeNull();
  expect(brand.queryByRole("button", { name: "Wham Bam" })).toBeNull();
  expect(screen.queryByRole("button", { name: /Flexi Plate/ })).toBeNull();
  await click(brand, "E3D");
  const field = screen.getByRole("searchbox");
  fireEvent.input(field, { target: { value: "ObXidian Unicorn" } });
  await screen.findByText("1 part");
  await screen.findByRole("button", { name: singleName });
  fireEvent.input(field, { target: { value: "Revo CR" } });
  await screen.findByText("0 parts");
  expect(brand.getByRole("button", { name: "E3D", pressed: true })).not.toBeNull();
  expect(screen.getByRole("button", { name: /^It isn’t listed/ })).not.toBeNull();
});

test("the toolhead or extruder choice includes both stored kinds and survives going back", async () => {
  const { screen } = mountParts(() => Response.json([]));
  await search(screen, "");
  const kind = () => within(screen.getByRole("group", { name: "Kind" }));
  const brand = () => within(screen.getByRole("group", { name: "Brand" }));
  await click(kind(), "Toolhead or extruder");
  expect(await brand().findByRole("button", { name: "Snapmaker" })).not.toBeNull();
  await click(brand(), "E3D");
  await click(screen, /Revo Hemera XS/);
  await click(screen, "Back");
  expect(kind().getByRole("button", { name: "Toolhead or extruder", pressed: true })).not.toBeNull();
  expect(brand().getByRole("button", { name: "E3D", pressed: true })).not.toBeNull();
  await screen.findByRole("button", { name: /Revo Hemera XS/ });
});

test("a single size is selected without a picker and one purchase creates distinct records", async () => {
  let parts: ListedPart[] = [];
  const { screen } = mountParts((url, init) => {
    if (url === partsUrl && init.method === "POST") {
      const { details, quantity, place } = JSON.parse(String(init.body));
      expect(quantity).toBe(2);
      expect(typeof details.catalog_size).toBe("string");
      expect(details).toMatchObject({
        catalog_entry: single,
        purchase: { seller: "Workshop supplier", order_number: "42", price: { amount: "14.90", currency: "EUR" } },
      });
      expect(details).not.toHaveProperty("fit");
      expect(place).toEqual({ kind: "shelf", name: "Drawer 1" });
      parts = ["1", "2"].map((suffix) => ({
        ...initial,
        id: suffix,
        place,
        return_shelf: place.name,
        details: { ...initial.details, ...details, code: `PART-${suffix}` },
      }));
      return Response.json({ ids: parts.map(({ id }) => id) }, { status: 201 });
    }
    if (url === partsUrl) return Response.json(parts);
    const part = parts.find(({ id }) => url === `${partsUrl}/${id}`);
    return part ? Response.json({ part, wear: part.wear, history: [event(part)] }) : missing();
  });
  await search(screen, "e3d unicorn");
  await click(screen, singleName);
  const form = within(screen.getByRole("form", { name: "Size and purchase" }));
  expect(form.queryByRole("combobox", { name: "Size" })).toBeNull();
  await form.findByText("0.4 mm");
  input(form, "How many", "2");
  input(form, "Shelf or bin (optional)", "Drawer 1");
  input(form, "Purchased from (optional)", "Workshop supplier");
  input(form, "Order number (optional)", "42");
  input(form, "Paid for each (optional)", "14.90");
  input(form, "Currency (optional)", "eur");
  fireEvent.submit(screen.getByRole("form", { name: "Size and purchase" }));
  await screen.findByText("2 parts added.");
  const facts = within(await screen.findByRole("region", { name: "Details" }));
  expect(facts.getByText("300 °C")).not.toBeNull();
  expect(facts.getByText("high flow")).not.toBeNull();
  await click(screen, "Parts & supplies");
  expect(await screen.findByRole("button", { name: /PART-1/ })).not.toBeNull();
  expect(screen.getByRole("button", { name: /PART-2/ })).not.toBeNull();
});

test("link and unlink restore the custom fit without moving or renaming the part", async () => {
  let part = initial;
  const history = [event(part)];
  const { screen } = mountParts((url, init) => {
    if (url === partsUrl) return Response.json([part]);
    if (url === `${partsUrl}/${part.id}`) return Response.json({ part, wear: part.wear, history });
    if (url !== `${partsUrl}/${part.id}/catalog` || init.method !== "PUT") return missing();
    const { revision, catalog_entry, catalog_size } = JSON.parse(String(init.body));
    expect(revision).toBe(part.revision);
    part = { ...part, revision: revision + 1, details: { ...part.details, catalog_entry, catalog_size } };
    history.unshift(
      event(part, catalog_entry ? { kind: "linked", catalog_entry, catalog_size } : { kind: "unlinked" }),
    );
    return new Response(null, { status: 204 });
  });
  await click(screen, /^Workshop nozzle/);
  await click(screen, "Link to the catalog");
  input(screen, "Search the catalog", "bondtech INDX nozzle");
  await click(screen, /Bondtech INDX High-Flow Nozzle/);
  const size = screen.getByRole<HTMLSelectElement>("combobox", { name: "Size" });
  const diameter = screen.getByRole<HTMLOptionElement>("option", { name: "0.4 mm" });
  fireEvent.change(size, { target: { value: diameter.value } });
  await click(screen, "Link part");
  await screen.findByText("Linked to the catalog.");
  expect(await screen.findByRole("heading", { name: initial.details.name, level: 1 })).not.toBeNull();
  const location = within(screen.getByRole("region", { name: "Where it is" }));
  expect(location.getByText("Bin 3")).not.toBeNull();
  expect(location.getByText(/Since 2027-01-01/)).not.toBeNull();
  expect(screen.getByText(/Linked to Bondtech/)).not.toBeNull();
  expect(
    within(screen.getByRole("region", { name: "Details" })).getAllByText(/Requires INDX Conversion Kit/).length,
  ).toBeGreaterThan(0);
  await click(screen, "Unlink");
  await click(screen, "Unlink part");
  await screen.findByText("Unlinked from the catalog.");
  expect(within(screen.getByRole("region", { name: "Details" })).getByText("Any printer")).not.toBeNull();
  expect(within(screen.getByRole("region", { name: "History" })).getByText("Added · Bin 3")).not.toBeNull();
});

test("a changed part does not allow a stale association to be sent again", async () => {
  const { screen } = mountParts((url) => {
    if (url === partsUrl) return Response.json([initial]);
    if (url === `${partsUrl}/${initial.id}`)
      return Response.json({ part: initial, wear: initial.wear, history: [event(initial)] });
    return new Response(null, { status: 409 });
  });
  await click(screen, /^Workshop nozzle/);
  await click(screen, "Link to the catalog");
  input(screen, "Search the catalog", "unicorn");
  await click(screen, singleName);
  await click(screen, "Link part");
  expect(await screen.findByText(/The part changed/)).toBe(screen.getByRole("alert"));
  expect(screen.getByRole("button", { name: "Link part" }).hasAttribute("disabled")).toBe(true);
});

test("a multi-size entry requires a choice and network uncertainty blocks a second purchase", async () => {
  let writes = 0;
  const { screen } = mountParts((url, init) => {
    if (url === partsUrl && init.method === "POST") {
      writes += 1;
      const { details, place } = JSON.parse(String(init.body));
      expect(details.name).toBe("Bondtech INDX High-Flow Nozzle · 0.6 mm");
      expect(details.catalog_entry).toBe("bondtech-indx-nozzle");
      expect(details.purchase).toBeNull();
      expect(place).toEqual({ kind: "holding" });
      throw new Error("Connection lost");
    }
    return Response.json([]);
  });
  await search(screen, "bondtech INDX nozzle");
  await click(screen, /Bondtech INDX High-Flow Nozzle/);
  const form = screen.getByRole("form", { name: "Size and purchase" });
  const size = within(form).getByRole("combobox", { name: "Size" });
  fireEvent.submit(form);
  expect(await screen.findByText("Choose a catalog size.")).toBe(screen.getByRole("alert"));
  expect(writes).toBe(0);
  fireEvent.change(size, {
    target: { value: within(form).getByRole<HTMLOptionElement>("option", { name: "0.6 mm" }).value },
  });
  fireEvent.submit(form);
  expect(await screen.findByText(/Could not confirm the save/)).toBe(screen.getByRole("alert"));
  expect(writes).toBe(1);
  expect(screen.getByRole("button", { name: "Add part" }).hasAttribute("disabled")).toBe(true);
});

test("the supply choice uses the existing counted-stock form", async () => {
  const { screen } = mountParts((url) => {
    if (url === partsUrl) return Response.json([]);
    if (url === listUrl) return list([]);
    return missing();
  });
  await click(screen, "Add part");
  await click(screen, /^A supply/);
  await screen.findByRole("form", { name: "Add item" });
});
