import { afterEach, expect, test } from "bun:test";
import { waitFor, within } from "@testing-library/dom";
import { printerFixture } from "../../../fleet-data/__tests__/printer-fixture";
import { element } from "../card";
import { API, cleanCardFixtures, mount, status, user } from "./parity-fixture";

afterEach(cleanCardFixtures);

const path = `${API}/parts/fitted`;
const nozzle = { printer_id: "atlas", kind: "nozzle", position: "Left", name: "Hardened 0.4 mm" };
const plate = { printer_id: "atlas", kind: "plate", position: "Bed", name: "Textured PEI" };

test("online cards show each fitting position and share inventory refreshes", async () => {
  const right = { ...nozzle, position: "Right", name: "Brass 0.6 mm" };
  let rows = [
    nozzle,
    right,
    plate,
    { printer_id: "other", position: "Toolhead", kind: "hotend", name: "Stock hotend" },
  ];
  const dual = printerFixture({
    toolheads: [
      { label: "Left", temperature: 20, target: 0, active: true },
      { label: "Right", temperature: 20, target: 0, active: false },
    ],
  });
  const { card, screen, doc, requests, changes } = mount(dual, {}, user([]), async (url) =>
    url === path ? Response.json(rows) : status(404),
  );
  const second = doc.createElement("printers-card");
  if (!(second instanceof element)) throw new Error("Missing registered card");
  second.printer = printerFixture({ id: "other", name: "Other printer" });
  doc.body.append(second);

  const atlas = within(await screen.findByRole("region", { name: "Fitted" }));
  const other = within(await within(second).findByRole("region", { name: "Fitted" }));
  expect(atlas.getByText("Nozzle · Left")).toBeDefined();
  expect(atlas.getByText("Nozzle · Right")).toBeDefined();
  expect(atlas.getByText(nozzle.name)).toBeDefined();
  expect(atlas.getByText(right.name)).toBeDefined();
  expect(atlas.getByText(plate.name)).toBeDefined();
  expect(atlas.queryByText("Stock hotend")).toBeNull();
  expect(other.getByText("Hotend")).toBeDefined();
  expect(other.getByText("Stock hotend")).toBeDefined();
  expect(other.getByText("Not recorded")).toBeDefined();
  expect(requests.filter(({ url }) => url === path)).toHaveLength(1);

  rows = rows.filter((row) => row !== plate && row !== right);
  changes.dispatchEvent(new MessageEvent("fitted-parts", { data: "{}" }));
  await waitFor(() => expect(atlas.queryByText(plate.name)).toBeNull());
  expect(atlas.getByText("Not recorded")).toBeDefined();
  expect(atlas.getByText(nozzle.name)).toBeDefined();
  card.expanded = false;
  await waitFor(() => expect(screen.queryByRole("region", { name: "Fitted" })).toBeNull());
});

test("nothing recorded is distinct from an offline or Compact card", async () => {
  const printer = printerFixture();
  const { card, screen, requests, click, observe } = mount(
    { ...printer, status: "unavailable" },
    {},
    user([]),
    async (url) => (url === path ? Response.json([]) : status(404)),
  );
  expect(screen.queryByRole("region", { name: "Fitted" })).toBeNull();
  expect(requests.filter(({ url }) => url === path)).toHaveLength(0);
  card.printer = printer;
  card.layout = "compact";
  await card.updateComplete;
  expect(screen.queryByRole("region", { name: "Fitted" })).toBeNull();
  expect(requests.filter(({ url }) => url === path)).toHaveLength(0);
  card.layout = "cards";
  const fitted = within(await screen.findByRole("region", { name: "Fitted" }));
  expect(fitted.getAllByText("Not recorded")).toHaveLength(2);
  const visits = observe("printers-fitted-open");
  const opener = await click("Fitted parts for Atlas");
  expect(visits).toEqual([{ printer: { id: printer.id, name: printer.name, model: printer.model.id }, opener }]);
  card.printer = { ...printer, status: "unavailable" };
  await waitFor(() => expect(screen.queryByRole("region", { name: "Fitted" })).toBeNull());
});
