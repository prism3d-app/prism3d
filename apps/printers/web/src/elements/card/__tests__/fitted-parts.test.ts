import { afterEach, expect, test } from "bun:test";
import { waitFor, within } from "@testing-library/dom";
import { printerFixture } from "../../../fleet-data/__tests__/printer-fixture";
import { element } from "../card";
import { API, cleanCardFixtures, mount, status, user } from "./parity-fixture";

afterEach(cleanCardFixtures);

const path = `${API}/parts/fitted`;
const nozzle = { printer_id: "atlas", kind: "nozzle", position: "Left", name: "Hardened 0.4 mm" };
const plate = { printer_id: "atlas", kind: "plate", position: "Bed", name: "Textured PEI" };

test("expanded and compact printer cards share fitted inventory and refresh after a change", async () => {
  const right = { ...nozzle, position: "Right", name: "Brass 0.6 mm" };
  let rows = [
    nozzle,
    right,
    plate,
    { printer_id: "other", position: "Toolhead", kind: "hotend", name: "Stock hotend" },
  ];
  const { card, screen, doc, requests, changes } = mount(printerFixture(), {}, user([]), async (url) =>
    url === path ? Response.json(rows) : status(404),
  );
  const second = doc.createElement("printers-card");
  if (!(second instanceof element)) throw new Error("Missing registered card");
  second.printer = printerFixture({ id: "other", name: "Other printer" });
  second.expanded = false;
  doc.body.append(second);

  const atlas = within(await screen.findByRole("region", { name: "Fitted" }));
  const other = within(await within(second).findByRole("region", { name: "Fitted" }));
  expect(atlas.getByText("Nozzles")).toBeDefined();
  expect(atlas.getByText("Hardened 0.4 mm · Brass 0.6 mm")).toBeDefined();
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
  card.expanded = false;
  const compact = within(await screen.findByRole("region", { name: "Fitted" }));
  expect(compact.getByText(nozzle.name)).toBeDefined();
});
