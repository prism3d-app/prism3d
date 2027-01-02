import { expect, test } from "bun:test";
import { fireEvent, within } from "@testing-library/dom";
import type { IndividualDetail, ListedPart, PartKind } from "../individual-api";
import { input, missing, mountParts, partsUrl, unknownWear, user } from "./fixture";

const id = "custom-part";
const title = "Add a custom part";
const kinds: readonly [PartKind, string, string][] = [
  ["nozzle", "Nozzle", "Print hours, filament weight and estimated abrasive length"],
  ["hotend", "Hotend", "Print hours"],
  ["plate", "Plate", "Prints on each side"],
  ["toolhead", "Toolhead", "Print hours"],
  ["extruder", "Extruder", "Print hours"],
  ["material_system", "Material system", "Print hours"],
  ["add_on", "Add-on", "Hours on a printer"],
  ["other", "Something else", "Hours on a printer"],
];

type Screen = ReturnType<typeof mountParts>["screen"];

async function click(screen: Screen, name: string | RegExp) {
  fireEvent.click(await screen.findByRole("button", { name }));
}

async function openCustom(screen: Screen) {
  await click(screen, "Add part");
  await click(screen, /^A custom part/);
  return screen.findByRole("form", { name: title });
}

function choose(form: HTMLElement, name: string, value: string) {
  fireEvent.change(within(form).getByRole("combobox", { name }), { target: { value } });
}

const optional = { catalog_entry: null, catalog_size: null, added_on: null, purchase: null };

function rememberedPart(capture: (draft: Record<string, unknown>) => void = () => {}) {
  let part: ListedPart | undefined;
  return (url: string, init: RequestInit) => {
    if (url === partsUrl && init.method === "POST") {
      const draft = JSON.parse(String(init.body));
      capture(draft);
      part = {
        id,
        revision: 1,
        worn: false,
        details: { ...optional, ...draft.details, code: "PART-CODE" },
        place: draft.place,
        return_shelf: draft.place.kind === "shelf" ? draft.place.name : null,
        wear: unknownWear,
      };
      return Response.json({ ids: [id] }, { status: 201 });
    }
    if (url === partsUrl) return Response.json(part ? [part] : []);
    if (url === `${partsUrl}/${id}` && part) {
      const answer: IndividualDetail = {
        part,
        wear: part.wear,
        history: [
          {
            part_revision: 1,
            previous_place: null,
            destination: part.place,
            actor: { kind: "person", profile_id: user.access.profile },
            catalog_change: null,
            logged_at: "2027-01-01T10:00:00Z",
          },
        ],
      };
      return Response.json(answer);
    }
    return missing();
  };
}

test.each(kinds)(
  "the %s kind is saved and shows the right wear description before saving",
  async (kind, label, wear) => {
    const name = `Handmade ${label}`;
    const { screen } = mountParts(
      rememberedPart((draft) => {
        expect(draft).toEqual({
          quantity: 1,
          place: { kind: "holding" },
          details: { name, kind, fit: { kind: "unknown" }, added_on: null, purchase: null },
        });
      }),
    );
    const form = await openCustom(screen);
    input(within(form), "Name", ` ${name} `);
    const selector = within(form).getByRole("combobox", { name: "Kind" });
    expect(within(selector).getByRole<HTMLOptionElement>("option", { name: label }).value).toBe(kind);
    choose(form, "Kind", kind);
    await within(form).findByText(new RegExp(`^${wear}\\. Suggested fitting position`));
    fireEvent.submit(form);
    await screen.findByText(`${name} added.`);
    const details = within(await screen.findByRole("region", { name: "Details" }));
    expect(details.getByText(label)).not.toBeNull();
    expect(within(screen.getByRole("region", { name: "Purchase" })).getByText("Not recorded")).not.toBeNull();
  },
);

test("It isn’t listed preserves the search on cancel and saves a handmade part that fits any printer", async () => {
  const name = "Printed fan duct, v3";
  const draftData = {
    details: { name, kind: "add_on", fit: { kind: "universal" }, added_on: "2026-12-28", purchase: null },
    place: { kind: "shelf", name: "Drawer 3" },
    quantity: 1,
  };
  const { screen, node } = mountParts(rememberedPart((draft) => expect(draft).toEqual(draftData)));
  await click(screen, "Add part");
  await click(screen, /^A part from the catalog/);
  fireEvent.input(screen.getByRole("searchbox", { name: "Search the catalog" }), { target: { value: "Fan duct" } });
  await click(screen, /^It isn’t listed/);
  expect(node.ownerDocument.activeElement).toBe(screen.getByLabelText("Name"));
  await click(screen, "Cancel");
  expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("Fan duct");
  await click(screen, /^It isn’t listed/);
  const form = await screen.findByRole("form", { name: title });
  input(within(form), "Name", name);
  choose(form, "Kind", "add_on");
  choose(form, "Fits", "universal");
  input(within(form), "Added on (optional)", "2026-12-28");
  input(within(form), "Shelf or bin (optional)", "Drawer 3");
  fireEvent.submit(form);
  const details = within(await screen.findByRole("region", { name: "Details" }));
  expect(details.getByText("Any printer")).not.toBeNull();
  const history = within(screen.getByRole("region", { name: "History" }));
  expect(history.getByText(/2026-12-28 · Recorded 2027-01-01/)).not.toBeNull();
  expect(within(screen.getByRole("region", { name: "Purchase" })).getByText("PART-CODE")).not.toBeNull();
});

test("specific fit retries a failed lookup and only saves exact selected models", async () => {
  let models = 0;
  let writes = 0;
  const save = rememberedPart((draft) => {
    writes += 1;
    expect(draft).toMatchObject({ details: { fit: { kind: "models", models: ["snapmaker-u1"] } } });
  });
  const { screen } = mountParts((url, init) => {
    if (url !== "/api/printer-models") return save(url, init);
    models += 1;
    if (models === 1) return new Response(null, { status: 503 });
    return Response.json([
      { id: "snapmaker-u1", name: "Snapmaker U1", description: "", protocol: "moonraker", drawing: "toolchanger" },
      { id: "other-moonraker", name: "Other Moonraker", description: "", protocol: "moonraker", drawing: "single" },
    ]);
  });
  const form = await openCustom(screen);
  input(within(form), "Name", "Other fitting");
  fireEvent.submit(form);
  await screen.findByText("Choose a kind of part.");
  choose(form, "Kind", "other");
  choose(form, "Fits", "models");
  await screen.findByText("Could not load printer models.");
  await click(screen, "Try again");
  const option = await screen.findByRole("checkbox", { name: "Snapmaker U1" });
  expect(screen.queryByRole("checkbox", { name: "Other Moonraker" })).toBeNull();
  fireEvent.submit(form);
  await screen.findByText(/Choose at least one printer model/);
  expect(writes).toBe(0);
  fireEvent.click(option);
  fireEvent.submit(form);
  await screen.findByText("Other fitting added.");
  expect(writes).toBe(1);
});

test("invalid quantity and incomplete price can be corrected before the part is added", async () => {
  let writes = 0;
  const { screen } = mountParts(
    rememberedPart((draft) => {
      writes += 1;
      expect(draft).toMatchObject({
        quantity: 1,
        details: { purchase: { price: { currency: "EUR", amount: "1.234567" } } },
      });
    }),
  );
  const form = await openCustom(screen);
  const fields = within(form);
  input(fields, "Name", "Order spare");
  choose(form, "Kind", "hotend");
  input(fields, "How many", "51");
  fireEvent.submit(form);
  await screen.findByText("Enter a whole number from 1 to 50.");
  input(fields, "How many", "1");
  input(fields, "Paid for each (optional)", "1.234567");
  fireEvent.submit(form);
  await screen.findByText(/Enter a price with up to six decimals/);
  expect(writes).toBe(0);
  input(fields, "Currency (optional)", "eur");
  fireEvent.submit(form);
  await screen.findByText("Order spare added.");
  expect(writes).toBe(1);
});
