import { expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import type { ListedPart, Place } from "../individual-api";
import { admin, missing, mountParts, partsUrl, unknownWear, user } from "./fixture";

const atlas = { id: "atlas", name: "Atlas", model: "mk4s" };
const bed: Place = { kind: "printer", printer_id: atlas.id, position: "Build surface" };
const stock: ListedPart = {
  id: "smooth",
  revision: 2,
  place: { kind: "shelf", name: "Rack 1" },
  worn: false,
  details: {
    kind: "plate",
    name: "Smooth PEI",
    fit: { kind: "models", models: [atlas.model] },
    code: null,
    catalog_entry: null,
    catalog_size: null,
    added_on: null,
    purchase: null,
  },
  wear: { ...unknownWear, prints: 0 },
  return_shelf: "Rack 1",
};
const current: ListedPart = {
  ...stock,
  id: "textured",
  revision: 4,
  place: bed,
  details: { ...stock.details, name: "Textured PEI" },
  return_shelf: "Rack 2",
};

type Screen = ReturnType<typeof mountParts>["screen"];
async function click(screen: Screen, name: string | RegExp) {
  fireEvent.click(await screen.findByRole("button", { name }));
}

test("the fitted screen changes only a reviewed stock plate and keeps its recorded position", async () => {
  const excluded = [
    { ...stock, details: { ...stock.details, name: "Non-fitting plate", fit: { kind: "models", models: ["xl"] } } },
    { ...stock, details: { ...stock.details, name: "Other printer plate" }, place: { ...bed, printer_id: "other" } },
    { ...stock, details: { ...stock.details, name: "Retired plate" }, place: { kind: "retired" } },
  ];
  const requests: string[] = [];
  const saving = Promise.withResolvers<Response>();
  let rows = [stock, current, ...excluded];
  const { screen, node } = mountParts(
    (url, init) => {
      requests.push(url);
      if (url === partsUrl) return Response.json(rows);
      expect(url).toBe(`${partsUrl}/${stock.id}/moves`);
      expect(init.method).toBe("POST");
      expect(JSON.parse(String(init.body))).toEqual({
        revision: 2,
        destination: bed,
        replacement: { id: current.id, revision: 4 },
      });
      rows = [{ ...stock, place: bed }];
      return saving.promise;
    },
    admin,
    atlas,
  );
  const heading = await screen.findByRole("heading", { name: "Fitted · Atlas" });
  expect(node.ownerDocument.activeElement).toBe(heading);
  await click(screen, /^Plate · Textured PEI/);
  const picker = within(await screen.findByRole("region", { name: "Change the plate" }));
  expect(picker.getByText("The current plate, Textured PEI, will return to Rack 2.")).toBeDefined();
  expect(picker.getByText("Rack 1 · 0 prints")).toBeDefined();
  for (const part of excluded) expect(picker.queryByText(part.details.name)).toBeNull();
  await click(screen, /^Smooth PEI/);
  await waitFor(() => expect(picker.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(true));
  saving.resolve(new Response(null, { status: 204 }));
  const receipt = within(await screen.findByRole("region", { name: "Plate changed" }));
  expect(receipt.getByText("Smooth PEI is on Atlas. Textured PEI went back to Rack 2.")).toBeDefined();
  await click(screen, "Back to fitted");
  await screen.findByRole("button", { name: /^Plate · Smooth PEI/ });
  expect(requests.every((url) => url === partsUrl || url === `${partsUrl}/${stock.id}/moves`)).toBe(true);
});

test("a stale plate selection refreshes the choices without resending the move", async () => {
  let writes = 0;
  let plate = stock;
  const { screen } = mountParts(
    (url, init) => {
      if (url === partsUrl) return Response.json([plate]);
      if (url !== `${partsUrl}/${stock.id}/moves`) return missing();
      writes++;
      expect(JSON.parse(String(init.body))).toEqual({
        revision: 2,
        destination: { kind: "printer", printer_id: atlas.id, position: "Bed" },
      });
      plate = { ...stock, revision: 3, place: bed };
      return new Response(null, { status: 409 });
    },
    admin,
    atlas,
  );
  await click(screen, /^Plate · Not recorded/);
  await click(screen, /^Smooth PEI/);
  const alert = await screen.findByRole("alert");
  expect(screen.getByText("A part or position changed. Review the current plates and choose again.")).toBe(alert);
  await waitFor(() => expect(screen.queryByRole("button", { name: /^Smooth PEI/ })).toBeNull());
  await screen.findByText(/^On the bed now/);
  expect(writes).toBe(1);
});

test("a monitoring user can see fitted plates but cannot choose one", async () => {
  const { screen } = mountParts((url) => (url === partsUrl ? Response.json([stock, current]) : missing()), user, atlas);
  await screen.findByText("Plate · Textured PEI");
  expect(screen.queryByRole("button", { name: /^Plate · Textured PEI/ })).toBeNull();
  await click(screen, "Close");
});

test("Fitted distinguishes the source and position of each recorded part", async () => {
  const left = {
    ...current,
    id: "left",
    details: { ...current.details, kind: "nozzle", name: "Hardened 0.4 mm" },
    place: { ...bed, position: "Left toolhead" },
    fitted_source: { kind: "printer" },
  } satisfies ListedPart;
  const right = {
    ...left,
    id: "right",
    place: { ...bed, position: "Right toolhead" },
    fitted_source: { kind: "factory" },
  } satisfies ListedPart;
  const parts = [
    left,
    right,
    { ...current, fitted_source: { kind: "person", profile_id: "ada" } },
    {
      ...current,
      id: "unnamed",
      place: { ...bed, position: "Side" },
      fitted_source: { kind: "person", profile_id: "missing" },
    },
  ];
  const { screen } = mountParts(
    (url) => {
      if (url === partsUrl) return Response.json(parts);
      if (url === "/api/people/ada/name") return Response.json({ name: "Ada" });
      return missing();
    },
    user,
    atlas,
  );
  await screen.findByText(/^Left toolhead · Reported by the printer/);
  expect(screen.getByText(/^Right toolhead · Came with the printer/)).toBeDefined();
  expect(await screen.findByText(/^Build surface · Chosen by Ada/)).toBeDefined();
  expect(screen.getByText(/^Side · Chosen by a person/)).toBeDefined();
  expect(screen.getAllByText("Nozzle · Hardened 0.4 mm")).toHaveLength(2);
  expect(screen.queryByText("Nozzle · Not recorded")).toBeNull();
});

test("Fitted shows unrecorded positions and can choose a first plate", async () => {
  const { screen } = mountParts((url) => (url === partsUrl ? Response.json([]) : missing()), admin, atlas);
  await screen.findByText("Nozzle · Not recorded");
  await click(screen, /^Plate · Not recorded/);
  expect(await screen.findByText("No other stock plates are listed for this printer.")).toBeDefined();
});

test("the picker does not choose which of several recorded plate placements to replace", async () => {
  const second = { ...current, id: "another", place: { ...bed, position: "Other bed" } };
  const { screen } = mountParts(
    (url) => (url === partsUrl ? Response.json([stock, current, second]) : missing()),
    admin,
    atlas,
  );
  await screen.findByText(
    "Review the bed and its recorded placements in Parts & supplies before changing the plate here.",
  );
  expect(screen.queryByRole("button", { name: /^Plate/ })).toBeNull();
});

test("with no spare plate the chooser links to Parts & supplies and Cancel leaves inventory alone", async () => {
  const requests: string[] = [];
  const { screen } = mountParts(
    (url, init) => {
      requests.push(init.method ?? "GET");
      return url === partsUrl ? Response.json([current]) : missing();
    },
    admin,
    atlas,
  );
  await click(screen, /^Plate · Textured PEI/);
  await screen.findByText("No other stock plates are listed for this printer.");
  expect(screen.getByRole("link", { name: "A plate that isn’t listed" }).getAttribute("href")).toBe("/printers/parts");
  await click(screen, "Cancel");
  await screen.findByRole("heading", { name: "Fitted · Atlas" });
  expect(requests).toEqual(["GET"]);
});
