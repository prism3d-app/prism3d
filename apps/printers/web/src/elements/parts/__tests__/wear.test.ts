import { expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import type { IndividualDetail } from "../individual-api";
import { input, list, listUrl, missing, mountParts, nozzle, partsUrl, unknownWear, user } from "./fixture";

const old: IndividualDetail = {
  part: {
    id: "part",
    revision: 1,
    worn: false,
    place: { kind: "holding" },
    details: {
      kind: "nozzle",
      name: "Shop nozzle",
      code: null,
      catalog_entry: null,
      catalog_size: null,
      added_on: null,
      fit: { kind: "unknown" },
      purchase: null,
    },
  },
  wear: { ...unknownWear, print_ms: 7_200_000, planned_filament_mg: 2_123_456 },
  history: [],
};

const detailPath = `${partsUrl}/${old.part.id}`;
type Change = NonNullable<IndividualDetail["history"][number]["wear_change"]>;

function history(change: Change): IndividualDetail["history"] {
  return [
    {
      part_revision: 2,
      previous_place: old.part.place,
      destination: old.part.place,
      logged_at: "2026-07-01T09:00:00Z",
      actor: { kind: "person", profile_id: user.access.profile },
      catalog_change: null,
      wear_change: change,
    },
  ];
}

async function click(screen: ReturnType<typeof mountParts>["screen"], name: string | RegExp) {
  const button = await screen.findByRole("button", { name });
  await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
  fireEvent.click(button);
}

test("marking a part worn adds it to Needs attention alongside supplies and to its history", async () => {
  let entry = old;
  const retired = {
    ...old.part,
    id: "retired-worn",
    worn: true,
    details: { ...old.part.details, name: "Retired nozzle" },
    place: { kind: "retired" },
  };
  const { screen } = mountParts((url, init) => {
    if (url === listUrl) return list([nozzle]);
    if (url === partsUrl) {
      return Response.json([entry.part, retired].map((part) => ({ ...part, return_shelf: null, wear: entry.wear })));
    }
    if (url === detailPath) return Response.json(entry);
    if (url !== `${detailPath}/wear`) return missing();
    expect(JSON.parse(String(init.body))).toEqual({ revision: 1, kind: "mark_worn" });
    entry = { ...old, part: { ...old.part, worn: true, revision: 2 }, history: history({ kind: "marked_worn" }) };
    return new Response(null, { status: 204 });
  });
  await click(screen, "Needs attention · 1");
  expect(screen.queryByRole("region", { name: "Worn parts" })).toBeNull();
  await click(screen, "Parts");
  await click(screen, /^Shop nozzle/);
  await click(screen, "Mark as worn");
  await within(await screen.findByRole("region", { name: "History" })).findByText("Marked as worn");
  expect(screen.queryByRole("button", { name: "Mark as worn" })).toBeNull();
  await click(screen, "Parts & supplies");
  await screen.findByRole("button", { name: /^Shop nozzle.*Worn/ });
  await click(screen, "Needs attention · 2");
  const worn = within(await screen.findByRole("region", { name: "Worn parts" }));
  expect(worn.getAllByRole("button")).toHaveLength(1);
  await click(screen, /^Shop nozzle.*Worn/);
  await screen.findByRole("heading", { name: "Shop nozzle" });
});

test("Correct lowers wear and keeps unchanged estimates exact and blanks unknown", async () => {
  let entry = old;
  const { screen } = mountParts((url, init) => {
    if (url === partsUrl) return Response.json([{ ...entry.part, return_shelf: null, wear: entry.wear }]);
    if (url === detailPath) return Response.json(entry);
    if (url !== `${detailPath}/wear`) return missing();
    const { revision, kind, expected, totals } = JSON.parse(String(init.body));
    expect({ revision, kind }).toEqual({ revision: 1, kind: "correct" });
    expect(expected).toEqual(old.wear);
    expect(totals).toEqual({ ...old.wear, print_ms: 3_600_000 });
    entry = {
      part: { ...old.part, revision: 2 },
      wear: totals,
      history: history({ kind: "corrected", previous: old.wear, totals }),
    };
    return new Response(null, { status: 204 });
  });
  await click(screen, /^Shop nozzle/);
  await click(screen, "Correct");
  const form = await screen.findByRole("form", { name: "Correct wear" });
  input(within(form), "Print hours", "1e3");
  fireEvent.submit(form);
  await screen.findByRole("alert");
  input(within(form), "Print hours", "1");
  fireEvent.submit(form);
  const audit = within(await screen.findByRole("region", { name: "History" }));
  await audit.findByText("Corrected wear totals");
  expect(audit.getByText("Print time: 2 h → 1 h")).not.toBeNull();
  expect(within(screen.getByRole("region", { name: "Wear" })).getByText("1 h")).not.toBeNull();
  await click(screen, "Parts & supplies");
  await screen.findByRole("button", { name: /^Shop nozzle.*1 h.*printed/ });
});

test("a cancelled correction makes no write, and a conflict reloads wear without replaying the draft", async () => {
  let entry = old;
  let writes = 0;
  const { screen, node } = mountParts((url) => {
    if (url === partsUrl) return Response.json([{ ...entry.part, return_shelf: null, wear: entry.wear }]);
    if (url === detailPath) return Response.json(entry);
    if (url !== `${detailPath}/wear`) return missing();
    writes += 1;
    entry = { ...old, wear: { ...old.wear, print_ms: 10_800_000 } };
    return new Response(null, { status: 409 });
  });
  await click(screen, /^Shop nozzle/);
  await click(screen, "Correct");
  await click(screen, "Cancel");
  const correct = await screen.findByRole("button", { name: "Correct" });
  expect(node.ownerDocument.activeElement).toBe(correct);
  expect(writes).toBe(0);

  await click(screen, "Correct");
  const form = await screen.findByRole("form", { name: "Correct wear" });
  input(within(form), "Print hours", "1");
  fireEvent.submit(form);
  const alert = await screen.findByRole("alert");
  expect(screen.getByText("The part changed. Review its current wear and try again.")).toBe(alert);
  expect(screen.queryByRole("form", { name: "Correct wear" })).toBeNull();
  await within(screen.getByRole("region", { name: "Wear" })).findByText("3 h");
  expect(writes).toBe(1);
});
