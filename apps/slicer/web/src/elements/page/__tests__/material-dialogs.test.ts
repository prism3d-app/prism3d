import { expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import type { MaterialEditor } from "../../../settings/material-editor";
import { MaterialDialogs } from "../material-dialogs";

const part = { source: 2, plate: 1, index: 0, copy: 3 };
const slots = [
  { name: "PETG", color: "#486991", tools: [0, 1], usedBy: ["Collar 1"] },
  { name: "PETG", color: "#dd7722", tools: [0], usedBy: ["Collar 2", "Painted faces"] },
  { name: "PLA", color: null, tools: [], usedBy: [] },
];
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const field = (name: string | RegExp) => screen.getByRole<HTMLSelectElement>("combobox", { name });
const select = (name: string | RegExp, value: string) => fireEvent.change(field(name), { target: { value } });
const toolOne = /Tool for filament 1/;
const toolTwo = /Tool for filament 2/;

function setup(overrides: Partial<MaterialEditor> = {}, inherited = 0) {
  const dialogs = new MaterialDialogs(document.body);
  const saved: Parameters<MaterialEditor["save"]>[] = [];
  const assigned: Parameters<MaterialEditor["assign"]>[] = [];
  const editor: MaterialEditor = {
    plateNumber: 2,
    slots,
    routes: [0, 0, null],
    supports: { body: 0, contact: null },
    current: () => true,
    async save(...change) {
      saved.push(change);
      return null;
    },
    async assign(...change) {
      assigned.push(change);
      return null;
    },
    ...overrides,
  };
  function trigger(text: string, open: (opener: HTMLElement) => void) {
    const opener = document.createElement("button");
    opener.textContent = text;
    opener.addEventListener("click", () => open(opener));
    document.body.append(opener);
  }
  trigger("Materials", (opener) => dialogs.route(opener, editor));
  for (const text of ["From parts", "From paint"]) {
    trigger(text, (opener) => dialogs.assign(opener, editor, part, "Collar 2", inherited));
  }
  return { dialogs, editor, saved, assigned };
}

test("one plate draft updates shared feeds and independent support roles before Done", async () => {
  const { editor, saved } = setup();
  click("Materials");
  expect(screen.getByRole("dialog", { name: "Material routing · Plate 2" })).toBeDefined();
  expect(screen.getAllByRole("status", { name: /Shared feed/ })).toHaveLength(2);
  select(toolOne, "1");
  expect(screen.getAllByRole("status", { name: /Dedicated feed/ })).toHaveLength(2);
  select("Support body", "");
  select("Support interface", "1");
  expect(editor.routes).toEqual([0, 0, null]);
  expect(editor.supports).toEqual({ body: 0, contact: null });
  expect(saved).toEqual([]);
  click("Done");
  expect(saved).toEqual([[[1, 0, null], { body: null, contact: 1 }]]);
  await waitFor(() => expect(screen.queryAllByRole("dialog").length).toBe(0));
});

test("review shows only uses of the chosen slot including staged roles, and keeps it numbered", () => {
  const { saved } = setup();
  click("Materials");
  select("Support interface", "1");
  select(toolTwo, "");
  const review = screen.getByRole("list", { name: "Uses of filament 2" });
  expect(within(review).getAllByRole("listitem")).toHaveLength(3);
  expect(within(review).getByText("Collar 2")).toBeDefined();
  expect(within(review).queryByText("Collar 1")).toBeNull();
  click("Keep filament");
  expect(field(toolTwo).value).toBe("0");
  expect(field("Support interface").value).toBe("1");
  click(/Review uses of filament 2/);
  click("Unassign tool");
  expect(field(toolTwo).value).toBe("");
  expect(field(toolTwo).getAttribute("aria-invalid")).toBe("true");
  expect(saved).toEqual([]);
  click("Done");
  expect(saved).toEqual([[[0, null, null], { body: 0, contact: 1 }]]);
});

test("Back discards all edits, including a reviewed unassignment", () => {
  const { saved } = setup();
  click("Materials");
  select("Support body", "1");
  select(toolOne, "");
  click("Unassign tool");
  click("Back");
  click("Materials");
  expect(field(toolOne).value).toBe("0");
  expect(field("Support body").value).toBe("0");
  expect(saved).toEqual([]);
});

test("an unsupported role is not offered and an unavailable route can be repaired", () => {
  const { saved } = setup({ supports: null, routes: [null, 3, null] });
  click("Materials");
  expect(screen.queryByRole("combobox", { name: /Support/ })).toBeNull();
  expect(field(toolTwo).value).toBe("3");
  expect(field(toolTwo).selectedOptions[0]?.disabled).toBe(true);
  expect(field(/Tool for filament 3/).disabled).toBe(true);
  click(/Review uses of filament 3/);
  expect(screen.queryByRole("button", { name: "Unassign tool" })).toBeNull();
  click("Keep filament");
  select(toolTwo, "0");
  click("Done");
  expect(saved).toEqual([[[null, 0, null], null]]);
});

test("a missing support filament remains visible until explicitly changed", () => {
  const { saved } = setup({ supports: { body: 8, contact: 0 } });
  click("Materials");
  expect(field("Support body").getAttribute("aria-invalid")).toBe("true");
  expect(field("Support body").value).toBe("8");
  select("Support body", "1");
  expect(field("Support body").getAttribute("aria-invalid")).toBe("false");
  click("Done");
  expect(saved).toEqual([[[0, 0, null], { body: 1, contact: 0 }]]);
});

test("both entry points choose a numbered default for just this occurrence and Cancel changes nothing", () => {
  const { assigned } = setup();
  click("From parts");
  expect(screen.getByRole("dialog", { name: "Paint · Color" })).toBeDefined();
  expect(button(/^Filament 1 · PETG/).getAttribute("aria-current")).toBe("true");
  expect(button(/^Filament 3 · PLA/).disabled).toBe(true);
  click("Cancel");
  expect(assigned).toEqual([]);
  click("From paint");
  click(/^Filament 2 · PETG/);
  expect(assigned).toEqual([[part, 1]]);
});

test("mapped filaments with the same color and name are distinct choices by number", async () => {
  const { assigned } = setup(
    { slots: slots.slice(0, 2).map((slot) => ({ ...slot, color: "#486991" })), routes: [1, 0] },
    1,
  );
  click("From paint");
  expect(button(/^Filament 2/).getAttribute("aria-current")).toBe("true");
  click(/^Filament 1/);
  await waitFor(() => expect(screen.queryAllByRole("dialog").length).toBe(0));
  expect(assigned).toEqual([[part, 0]]);
});

test("missing default and unavailable mappings are surfaced, not silently substituted", () => {
  const { assigned } = setup({ routes: [null, 1, null] }, 8);
  click("From parts");
  expect(screen.getByRole("alert")).toBeDefined();
  expect(button(/^Filament 1/).disabled).toBe(true);
  expect(button(/^Filament 2/).disabled).toBe(true);
  expect(assigned).toEqual([]);
});

test("a refusal preserves the staged values and allows a correction", async () => {
  const { editor, saved } = setup();
  const save = editor.save;
  editor.save = async () => "Incompatible";
  click("Materials");
  select(toolOne, "1");
  click("Done");
  await screen.findByRole("alert");
  expect(field(toolOne).value).toBe("1");
  editor.save = save;
  select("Support body", "1");
  click("Done");
  expect(saved).toEqual([[[1, 0, null], { body: 1, contact: null }]]);
});

test("a stale editor cannot assign a new default", () => {
  const { assigned } = setup({ current: () => false });
  click("From parts");
  click(/^Filament 2/);
  expect(screen.getByRole("alert")).toBeDefined();
  expect(assigned).toEqual([]);
});

test("a failed write recovers in the same inspector with its original default", async () => {
  setup({ assign: () => Promise.reject(new Error("Write failed")) });
  click("From parts");
  click(/^Filament 2/);
  await screen.findByRole("alert");
  expect(button(/^Filament 1/).getAttribute("aria-current")).toBe("true");
  click("Cancel");
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("closing during a write isolates the next dialog from its late response", async () => {
  const pending = Promise.withResolvers<string | null>();
  const { dialogs } = setup({ assign: () => pending.promise });
  click("From parts");
  click(/^Filament 2/);
  expect(screen.queryByRole("button", { name: /^Filament 2/ })).toBeNull();
  dialogs.close();
  click("Materials");
  pending.resolve(null);
  await pending.promise;
  expect(screen.getByRole("dialog", { name: "Material routing · Plate 2" })).toBeDefined();
});
