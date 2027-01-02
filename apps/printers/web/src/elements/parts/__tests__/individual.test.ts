import { expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import type { IndividualDetail, IndividualPart, PartWear, Place } from "../individual-api";
import { admin, list, listUrl, missing, mountParts, partsUrl, unknownWear, user } from "./fixture";

const holding: Place = { kind: "holding" };
const shelf: Place = { kind: "shelf", name: "Bin 3" };
const fitted: Place = { kind: "printer", printer_id: "atlas", position: "Left toolhead" };
const retired: Place = { kind: "retired" };
const primary: IndividualPart = {
  id: "spare",
  revision: 1,
  place: holding,
  worn: false,
  details: {
    name: "Hardened nozzle",
    kind: "nozzle",
    code: "N4K7Q",
    fit: { kind: "universal" },
    catalog_entry: null,
    catalog_size: null,
    added_on: null,
    purchase: { seller: "Example Tools", order_number: "EX-22", bought_on: "2026-01-01", price: null },
  },
};

function event(
  destination: Place,
  part_revision: number,
  previous_place: Place | null = null,
): IndividualDetail["history"][number] {
  return {
    part_revision,
    destination,
    previous_place,
    catalog_change: null,
    logged_at: "2026-07-01T09:00:00Z",
    actor: { kind: "person", profile_id: user.access.profile } as const,
  };
}

function detail(part: IndividualPart, history = [event(part.place, 1)]): IndividualDetail {
  return { part, history, wear: unknownWear };
}

function listed(part: IndividualPart, return_shelf: string | null = null, wear: PartWear = unknownWear) {
  return { ...part, return_shelf, wear };
}

type Screen = ReturnType<typeof mountParts>["screen"];

async function click(screen: Screen, name: string | RegExp) {
  const button = await screen.findByRole("button", { name });
  await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
  fireEvent.click(button);
}

test("the empty Parts list is separate from supplies and does not open the fleet", async () => {
  const requests: string[] = [];
  const { screen } = mountParts((url) => {
    requests.push(url);
    return url === listUrl ? list([]) : Response.json([]);
  });
  await screen.findByRole("heading", { name: "No parts yet" });
  expect(requests.sort()).toEqual([partsUrl, listUrl].sort());
  expect(screen.queryByRole("region", { name: "Inventory" })).toBeNull();
});

test("a part in Holding opens its six cards and the back button restores focus", async () => {
  const { screen, node } = mountParts((url) => {
    if (url === partsUrl) return Response.json([listed(primary)]);
    if (url === `${partsUrl}/${primary.id}`) return Response.json(detail(primary));
    return missing();
  });
  await click(screen, /Hardened nozzle.*Holding.*N4K7Q/);
  await screen.findByRole("region", { name: "Where it is" });
  for (const name of ["Wear", "Upkeep", "History", "Details", "Purchase"]) {
    expect(screen.getByRole("region", { name })).not.toBeNull();
  }
  expect(within(screen.getByRole("region", { name: "Wear" })).getByText("No wear recorded.")).not.toBeNull();
  expect(within(screen.getByRole("region", { name: "Purchase" })).getByText("Example Tools")).not.toBeNull();
  await click(screen, "Parts & supplies");
  const trigger = await screen.findByRole("button", { name: /^Hardened nozzle/ });
  expect(node.ownerDocument.activeElement).toBe(trigger);
});

test("shows known wear on the list and labels nozzle estimates without replacing unknowns with zero", async () => {
  const wear: PartWear = {
    ...unknownWear,
    print_ms: 7_200_000,
    planned_filament_mg: 6_400_000,
    planned_abrasive_filament_mm: 3100,
  };
  const plate: IndividualPart = {
    ...primary,
    id: "plate",
    details: { ...primary.details, kind: "plate", name: "Textured plate" },
  };
  const plain = { ...primary, id: "plain", details: { ...primary.details, name: "Unrecorded nozzle" } };
  const { screen } = mountParts((url) => {
    if (url === partsUrl) {
      return Response.json([
        listed(primary, null, wear),
        listed(plate, null, { ...unknownWear, prints: 0 }),
        listed(plain),
      ]);
    }
    if (url === `${partsUrl}/${primary.id}`) return Response.json({ ...detail(primary), wear });
    return missing();
  });
  await screen.findByRole("button", { name: /Textured plate.*0\s+prints/ });
  await screen.findByRole("button", { name: /Unrecorded nozzle.*Not recorded/ });
  await click(screen, /Hardened nozzle.*2 h.*printed/);
  const card = within(await screen.findByRole("region", { name: "Wear" }));
  for (const text of ["2 h", "6.4 kg", "3.1 m", "Estimated filament weight", "Estimated abrasive length"]) {
    expect(card.getByText(text, { exact: true })).not.toBeNull();
  }
});

test("the list shows recorded fit using the saved model name, without opening the fleet", async () => {
  const item: IndividualPart = {
    ...primary,
    details: { ...primary.details, fit: { kind: "models", models: ["atlas-model"] } },
  };
  const { screen } = mountParts((url) => {
    if (url === partsUrl) return Response.json([listed(item)]);
    if (url === listUrl) return list([]);
    if (url === "/api/printer-models") {
      return Response.json([
        { id: "atlas-model", name: "Atlas Model", description: "", protocol: "moonraker", drawing: "single" },
      ]);
    }
    throw new Error(`Unexpected read: ${url}`);
  });
  await screen.findByRole("button", { name: /Hardened nozzle.*Fits: Atlas Model/ });
});

test("retirement is confirmed, keeps history, and leaves a readable part with no Move action", async () => {
  let entry = detail(primary);
  const { screen } = mountParts((url, init) => {
    if (url === partsUrl) return Response.json([listed(entry.part)]);
    if (url === `${partsUrl}/${primary.id}`) return Response.json(entry);
    if (url !== `${partsUrl}/${primary.id}/moves`) return missing();
    expect(JSON.parse(String(init.body))).toEqual({ revision: 1, destination: retired });
    entry = detail({ ...primary, revision: 2, place: retired }, [event(retired, 2, holding), event(holding, 1)]);
    return new Response(null, { status: 204 });
  });
  await click(screen, /^Hardened nozzle/);
  await click(screen, "Move");
  await click(screen, /^Retire it/);
  await click(screen, "Retire part");
  await within(await screen.findByRole("region", { name: "History" })).findByText("Retired", { exact: true });
  expect(screen.queryByRole("button", { name: "Move" })).toBeNull();
});

test.each([204, 409])("reviews the exact fitted part before sending a replacement (%s)", async (status) => {
  let entry = detail(primary);
  const occupant = {
    ...primary,
    id: "fitted",
    revision: 2,
    place: fitted,
    details: { ...primary.details, name: "Old nozzle" },
  };
  const { screen } = mountParts((url, init) => {
    if (url === partsUrl) return Response.json([listed(entry.part), listed(occupant, shelf.name)]);
    if (url === "/api/printers/") return Response.json([{ id: "atlas", name: "Atlas" }]);
    if (url === `${partsUrl}/${primary.id}`) return Response.json(entry);
    if (url !== `${partsUrl}/${primary.id}/moves`) return missing();
    expect(JSON.parse(String(init.body))).toEqual({
      revision: 1,
      destination: fitted,
      replacement: { id: "fitted", revision: 2 },
    });
    if (status === 204) entry = detail({ ...primary, revision: 2, place: fitted });
    return new Response(null, { status });
  }, admin);
  await click(screen, /^Hardened nozzle/);
  await click(screen, "Move");
  await click(screen, /Atlas.*Left toolhead.*Old nozzle/);
  await screen.findByText("Old nozzle will return to Bin 3.");
  await click(screen, "Move part");
  if (status === 204) {
    await screen.findByText("Moved to Atlas · Left toolhead. Old nozzle returned to Bin 3.");
  } else {
    expect(await screen.findByText(/The part or position changed/)).toBe(screen.getByRole("alert"));
    await within(screen.getByRole("region", { name: "Where it is" })).findByText("Holding");
  }
});

test("a new shelf is saved once, and the next move offers the same shelf again", async () => {
  let entry = detail(primary);
  const destinations: Place[] = [];
  const { screen } = mountParts((url, init) => {
    if (url === partsUrl) return Response.json([listed(entry.part)]);
    if (url === "/api/printers/") return Response.json([]);
    if (url === `${partsUrl}/${primary.id}`) return Response.json(entry);
    if (url !== `${partsUrl}/${primary.id}/moves`) return missing();
    const { destination, revision } = JSON.parse(String(init.body)) as { destination: Place; revision: number };
    expect(revision).toBe(entry.part.revision);
    destinations.push(destination);
    entry = detail({ ...entry.part, revision: revision + 1, place: destination }, [
      event(destination, revision + 1, entry.part.place),
      ...entry.history,
    ]);
    return new Response(null, { status: 204 });
  });
  await click(screen, /^Hardened nozzle/);
  await click(screen, "Move");
  const shelfForm = await screen.findByRole("form", { name: "Another shelf or bin", hidden: true });
  fireEvent.input(within(shelfForm).getByLabelText("Shelf or bin"), { target: { value: " Bin 3 " } });
  fireEvent.submit(shelfForm);
  await click(screen, "Move part");
  await screen.findByText("Moved to Bin 3.");
  await click(screen, "Move");
  await click(screen, /^Holding/);
  await click(screen, "Move part");
  await screen.findByText("Moved to Holding.");
  await click(screen, "Move");
  await screen.findByRole("button", { name: /Bin 3.*Where it was kept before/ });
  expect(destinations).toEqual([shelf, holding]);
});

test("a fitted part without a printer grant is readable but is not movable", async () => {
  const attached = { ...primary, place: fitted };
  const { screen } = mountParts((url) => {
    if (url === partsUrl) return Response.json([listed(attached)]);
    if (url === "/api/printers/") return Response.json([]);
    if (url === `${partsUrl}/${primary.id}`) {
      return Response.json(
        detail(attached, [
          {
            ...event(fitted, 2, holding),
            actor: { kind: "printer", printer_id: fitted.printer_id },
          },
        ]),
      );
    }
    return missing();
  });
  await click(screen, /^Hardened nozzle/);
  await screen.findAllByText(/Reported by the printer/);
  expect(screen.queryByRole("button", { name: "Move" })).toBeNull();
});

test("factory opening history names the catalog without claiming a printer report", async () => {
  const attached = { ...primary, place: fitted, details: { ...primary.details, purchase: null } };
  const { screen } = mountParts((url) => {
    if (url === partsUrl) return Response.json([listed(attached)]);
    if (url === `${partsUrl}/${attached.id}`)
      return Response.json(
        detail(attached, [
          {
            ...event(fitted, 1),
            actor: { kind: "factory", printer_id: fitted.printer_id, catalog_version: "2027.1.1" },
          },
        ]),
      );
    return missing();
  });
  await click(screen, /^Hardened nozzle/);
  const history = within(await screen.findByRole("region", { name: "History" }));
  await history.findByText(/Factory setup · catalog 2027\.1\.1$/);
  expect(history.queryByText(/Reported by the printer/)).toBeNull();
});

test("a plate suggests a bed and does not suggest replacing the nozzle", async () => {
  const plate = { ...primary, details: { ...primary.details, kind: "plate", name: "Bench plate" } } as const;
  const nozzle = { ...primary, id: "fitted", place: fitted };
  const { screen } = mountParts((url) => {
    if (url === partsUrl) return Response.json([listed(plate), listed(nozzle)]);
    if (url === "/api/printers/") return Response.json([{ id: "atlas", name: "Atlas" }]);
    if (url === `${partsUrl}/${plate.id}`) return Response.json(detail(plate));
    return missing();
  }, admin);
  await click(screen, /^Bench plate/);
  await click(screen, "Move");
  expect((await screen.findByPlaceholderText("e.g. Bed")).getAttribute("name")).toBe("position");
  expect(screen.queryByRole("button", { name: /Left toolhead/ })).toBeNull();
});

test("a position can be entered by name and a failed request asks to review the latest history", async () => {
  const occupant = { ...primary, id: "fitted", place: fitted, details: { ...primary.details, name: "Old nozzle" } };
  let writes = 0;
  const target = { ...fitted, position: "Right toolhead" };
  const { screen } = mountParts((url) => {
    if (url === partsUrl) return Response.json([listed(primary), listed(occupant)]);
    if (url === "/api/printers/") return Response.json([{ id: "atlas", name: "Atlas" }]);
    if (url === `${partsUrl}/${primary.id}`) return Response.json(detail(primary));
    if (url === `${partsUrl}/${primary.id}/moves`) {
      writes += 1;
      return new Response(null, { status: 503 });
    }
    return missing();
  }, admin);
  await click(screen, /^Hardened nozzle/);
  await click(screen, "Move");
  await click(screen, /Atlas.*Left toolhead.*Old nozzle/);
  await screen.findByText("Old nozzle will return to Holding.");
  await click(screen, "Back");
  const form = await screen.findByRole("form", { name: "Fit to a printer", hidden: true });
  fireEvent.input(within(form).getByLabelText("Position"), { target: { value: target.position } });
  fireEvent.submit(form);
  await screen.findByText("Hardened nozzle → Atlas · Right toolhead");
  await click(screen, "Move part");
  expect(await screen.findByText(/Could not confirm the move/)).toBe(screen.getByRole("alert"));
  expect(writes).toBe(1);
});
