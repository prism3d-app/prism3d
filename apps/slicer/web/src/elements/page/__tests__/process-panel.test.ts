import { afterEach, beforeEach, expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import type { EngineDescription, Setting } from "@prism3d/slicer-sdk/protocol";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { twoPlates } from "../../../local/__tests__/jobs-fixture";
import { available, catalog, description } from "../../../local/__tests__/metadata";
import { describeLocal } from "../../../local/plate";
import { ModelReader } from "../../../open/model-reader";
import { SlicerPage } from "../page";
import type { ProcessCatalog } from "../process-fields";

if (!customElements.get("slicer-page")) customElements.define("slicer-page", SlicerPage);
const original = globalThis.Blob;
const cleanup: (() => void)[] = [];
beforeEach(() => {
  Object.assign(globalThis, { Blob: NativeBlob });
});
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  Object.assign(globalThis, { Blob: original });
});

const profile = "ab123456-1234-4567-8901-123456789abc";
const extra = "First layer speed on small exposed overhangs";
const rules: readonly Setting[] = [
  ...description.settings,
  { scope: "process", key: "support", type: "boolean", default: false },
  {
    scope: "process",
    key: "style",
    type: "choice",
    choices: ["Tree", "Normal"],
    requires: { key: "support", equals: true },
  },
  { scope: "process", key: "width", type: "number", unit: "mm", min: 0, max: 1, default: 0 },
  { scope: "process", key: "velocity", type: "number", unit: "mm/s", min: 1, max: 80, default: 12 },
  { scope: "process", key: "unverified", type: "boolean" },
];
const fields: ProcessCatalog["fields"] = [
  { scope: "process", key: "walls", meaning: "wall-loops", role: "shell", unit: "count" },
  { scope: "process", key: "support", meaning: "supports", role: "mode", unit: null },
  { scope: "process", key: "style", meaning: "supports", role: "style", unit: null },
  { scope: "process", key: "width", meaning: "line-width", role: "outer-wall", unit: "mm", automatic: 0 },
  {
    scope: "process",
    key: "velocity",
    meaning: "speed",
    role: "overhang",
    unit: "mm/s",
    display: { label: extra, group: "Motion", aliases: ["unsupported edge speed"] },
  },
];
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const value = async (name: string, expected: string) => waitFor(() => expect(button(name).textContent).toBe(expected));
const search = () => screen.getByRole("searchbox", { name: "Search settings" });
const find = (text: string) => fireEvent.input(search(), { target: { value: text } });
const enter = (name: string, number: string) =>
  fireEvent.input(screen.getByRole("spinbutton", { name }), { target: { value: number } });

async function mount(entries = fields, enabled = true, settings = rules, features: EngineDescription["features"] = []) {
  const model = await twoPlates();
  const engine: EngineDescription = { ...description, settings, features };
  const entry = await describeLocal(engine);
  if (entry.status !== "ready") throw new Error(entry.reason);
  const { selection } = entry;
  const lifetime = new AbortController();
  const runtime = new BrowserRuntime({
    installed: [{ id: "slicer", apiBase: "/api/slicer/" }],
    fetch: async (path) =>
      path.endsWith("/profiles")
        ? Response.json([])
        : Response.json({
            profile_scope: profile,
            revision: "ef123456-1234-4567-8901-123456789abc",
            enabled: enabled ? ["one"] : [],
          }),
    browserEngines: () => available(selection).distributions,
    browserSlice: () => ({
      engine,
      lifetime: lifetime.signal,
      timeoutMs: 5000,
      source: () => ({
        profiles: async () => catalog,
        worker: async () => {
          throw new Error("Unexpected worker");
        },
      }),
    }),
  });
  runtime.setSession({ epoch: 1, access: { role: "user", profile, version: 1, printer_ids: [] } });
  runtime.openWork.hold(model);
  model.plans.select("plate1", selection);
  model.plans.select("plate2", selection);
  const page = new SlicerPage([{ selection, fields: entries }]);
  page.runtime = runtime;
  document.body.append(page);
  cleanup.push(() => {
    page.remove();
    runtime.openWork.close(model);
    runtime.setSession(null);
  });
  const opener = await screen.findByRole("button", { name: "Review print settings" });
  fireEvent.click(opener);
  return { page, model, lifetime, runtime, selection };
}

const localFields = fields.map((field) => (field.key === "walls" ? { ...field, local: true as const } : field));

async function selectFirst(page: SlicerPage) {
  click("Plates & parts");
  const row = await screen.findByRole("button", { name: "Select Part 1" });
  await waitFor(() => expect(row.hasAttribute("disabled")).toBe(false));
  fireEvent.click(row);
  await page.updateComplete;
  expect(row.getAttribute("aria-pressed")).toBe("true");
}

test("only explicitly choosing the selected part exposes its local controls, even after changing height", async () => {
  const { model, page } = await mount(localFields, true, rules, ["localSettings"]);
  await value("Wall loops", "2");
  click("Plate 1");
  await page.updateComplete;
  await selectFirst(page);
  const edit = "Edit part: Part 1";
  expect(button("Plate 1").getAttribute("aria-pressed")).toBe("true");
  expect(button(edit).getAttribute("aria-pressed")).toBe("false");
  click(edit);
  await page.updateComplete;
  expect(button(edit).getAttribute("aria-pressed")).toBe("true");
  expect(screen.queryByRole("button", { name: "Support mode" })).toBeNull();
  click("Full");
  await page.updateComplete;
  expect(screen.queryByRole("button", { name: "Outer wall width" })).toBeNull();
  find("Perimeters");
  await page.updateComplete;
  click("Wall loops");
  await page.updateComplete;
  expect(document.activeElement).toBe(button("Wall loops"));
  const stamp = model.editStamp;
  click("Wall loops");
  enter("Wall loops", "0");
  click("Apply");
  expect(screen.getByRole("spinbutton", { name: "Wall loops" }).getAttribute("aria-invalid")).toBe("true");
  enter("Wall loops", "3");
  click("Cancel");
  expect(model.editStamp).toBe(stamp);
  click("Return to model");
  await page.updateComplete;
  expect(button(edit).getAttribute("aria-pressed")).toBe("true");
  const switcher = screen.getByRole("combobox", { name: "Active plate" });
  fireEvent.change(switcher, { target: { selectedIndex: 1 } });
  await page.updateComplete;
  await screen.findByRole("button", { name: "Plate 2" });
  await value("Wall loops", "2");
  expect(screen.queryByRole("button", { name: edit })).toBeNull();
  expect(button("Plate 2").getAttribute("aria-pressed")).toBe("true");
});

test("a part override follows its own history, separate from the plate and a region with the same key", async () => {
  const { model, page, selection } = await mount(localFields, true, rules, ["localSettings"]);
  await value("Wall loops", "2");
  const region = { "i0.p0.f0": { walls: 4 } };
  model.plans.configure("plate1", selection, {
    distributionId: "one",
    machine: {},
    filaments: [{}],
    process: { walls: 3 },
    local: region,
  });
  await page.updateComplete;
  await value("Wall loops", "2");
  await selectFirst(page);
  click("Edit part: Part 1");
  await value("Wall loops", "3");
  click("Wall loops");
  enter("Wall loops", "2");
  click("Apply");
  await value("Wall loops", "2");
  const local = () => model.plans.read("plate1")?.overrides?.local;
  expect(local()).toEqual({ ...region, i0: { walls: 2 } });
  expect(model.plans.process("plate1")?.plate).toEqual({ walls: 3 });
  expect(model.plans.read("plate2")?.overrides?.local).toEqual({});
  const row = button("Wall loops").closest(".slicer-page-process-row");
  expect(row?.querySelector("[data-region-override] [data-inherited]")?.textContent).toBe("Plate: 3");
  click("Reset Wall loops");
  await value("Wall loops", "3");
  expect(local()).toEqual(region);
  click("Undo");
  await value("Wall loops", "2");
  expect(local()).toEqual({ ...region, i0: { walls: 2 } });
  click("Undo");
  await value("Wall loops", "3");
  expect(local()).toEqual(region);
  click("Redo");
  await value("Wall loops", "2");
});

test("a selected part cannot widen a disabled feature into a plate edit", async () => {
  const { page, model } = await mount(localFields);
  await value("Wall loops", "2");
  const stamp = model.editStamp;
  await selectFirst(page);
  expect(page.querySelector('[data-part-settings-unavailable="localSettings"]')?.getAttribute("role")).toBe("status");
  expect(screen.queryByRole("button", { name: "Edit part: Part 1" })).toBeNull();
  expect(button("Global").getAttribute("aria-pressed")).toBe("true");
  expect(model.editStamp).toBe(stamp);
});

test("a local-capable engine still needs a reviewed binding for this target", async () => {
  const { page } = await mount(fields, true, rules, ["localSettings"]);
  await value("Wall loops", "2");
  await selectFirst(page);
  expect(page.querySelector('[data-part-settings-unavailable="unsupported"]')?.getAttribute("role")).toBe("status");
  expect(page.querySelector('[data-scope="part"]')).toBeNull();
});

test("fifteen reviewed shortcuts appear in five groups regardless of the native key or declaration order", async () => {
  const meanings = [
    ["layer-height", "regular"],
    ["layer-height", "first"],
    ["seam", "position"],
    ["solid-layers", "top"],
    ["solid-layers", "bottom"],
    ["density", "sparse"],
    ["pattern", "sparse"],
    ["overlap", "wall"],
    ["speed", "outer-wall"],
    ["speed", "inner-wall"],
    ["speed", "travel"],
    ["brim", "type"],
  ] as const;
  const entries = meanings.map(([meaning, role], index) => ({
    meaning,
    role,
    scope: "process" as const,
    key: `native_${index}`,
    unit: null,
  }));
  const extraRules: Setting[] = entries.map(({ scope, key }) => ({ scope, key, type: "choice", choices: ["Default"] }));
  const { page } = await mount([...fields, ...entries.reverse()], true, [...rules, ...extraRules]);
  await value("Wall loops", "2");
  const groups = Array.from(page.querySelectorAll(".slicer-page-section"));
  expect(groups.map((group) => group.querySelectorAll("[data-process-field]").length)).toEqual([3, 3, 3, 3, 3]);
  click("Speed");
  await page.updateComplete;
  expect(button("Speed").getAttribute("aria-pressed")).toBe("true");
  find("external perimeter speed");
  await page.updateComplete;
  click("Outer wall");
  await page.updateComplete;
  expect(document.activeElement).toBe(button("Outer wall"));
  expect(button("Standard").getAttribute("aria-pressed")).toBe("true");
});

test("Global changes reach both plates, a plate exception survives undo and redo, and reset restores inheritance", async () => {
  const { model, page } = await mount();
  await value("Wall loops", "2");
  click("Wall loops");
  enter("Wall loops", "3");
  click("Apply");
  await value("Wall loops", "3");
  expect(model.plans.process("plate2")).toEqual({ global: { walls: 3 }, plate: {} });
  click("Plate 1");
  await page.updateComplete;
  click("Wall loops");
  enter("Wall loops", "4");
  click("Apply");
  await value("Wall loops", "4");
  expect(model.plans.process("plate1")?.plate).toEqual({ walls: 4 });
  click("Undo");
  await value("Wall loops", "3");
  click("Redo");
  await value("Wall loops", "4");
  const active = screen.getByRole("combobox", { name: "Active plate" });
  fireEvent.change(active, { target: { selectedIndex: 1 } });
  await value("Wall loops", "3");
  expect(button("Plate 2").getAttribute("aria-pressed")).toBe("true");
  fireEvent.change(active, { target: { selectedIndex: 0 } });
  await value("Wall loops", "4");
  click("Reset Wall loops");
  await value("Wall loops", "3");
  expect(model.plans.process("plate1")?.plate).toEqual({});
});

test("invalid counts and canceled edits leave the selection, stamp and keyboard position intact", async () => {
  const { model } = await mount();
  await value("Wall loops", "2");
  const stamp = model.editStamp;
  const opener = button("Wall loops");
  fireEvent.click(opener);
  enter("Wall loops", "0");
  click("Apply");
  expect(screen.getByRole("alert").hidden).toBe(false);
  const field = screen.getByRole("spinbutton", { name: "Wall loops" });
  expect(document.activeElement).toBe(field);
  expect(field.getAttribute("aria-invalid")).toBe("true");
  enter("Wall loops", "3");
  click("Cancel");
  expect(document.activeElement).toBe(opener);
  expect(model.editStamp).toBe(stamp);
});

test("reopening an edited 3MF keeps Global and plate sources distinct", async () => {
  const { model, runtime, page } = await mount();
  await value("Wall loops", "2");
  click("Wall loops");
  enter("Wall loops", "3");
  click("Apply");
  await value("Wall loops", "3");
  click("Plate 1");
  await page.updateComplete;
  click("Wall loops");
  enter("Wall loops", "4");
  click("Apply");
  await value("Wall loops", "4");
  const written = await model.writeEditable();
  if (written.status !== "ready") throw new Error(written.status);
  const reader = ModelReader.forRuntime(runtime);
  const reopened = reader.open("saved.3mf", written.file);
  cleanup.push(() => reader.cancel());
  await reopened.opened;
  fireEvent.click(await screen.findByRole("button", { name: "Review print settings" }));
  await value("Wall loops", "3");
  click("Plate 1");
  await value("Wall loops", "4");
  expect(reopened.plans.process("plate1")).toEqual({ global: { walls: 3 }, plate: { walls: 4 } });
});

test("search from Standard reaches a Full-only alias, rejects the automatic sentinel and returns to the same scope", async () => {
  const { page, model } = await mount();
  await value("Wall loops", "2");
  click("Plate 1");
  find("external perimeter width");
  await page.updateComplete;
  click("Outer wall width");
  await value("Outer wall width", "Automatic");
  expect(button("Full").getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(button("Outer wall width"));
  click("Outer wall width");
  fireEvent.click(screen.getByRole("checkbox", { name: "Automatic" }));
  enter("Outer wall width", "0");
  click("Apply");
  expect(screen.getByRole("alert").hidden).toBe(false);
  enter("Outer wall width", "0.42");
  click("Apply");
  await value("Outer wall width", "0.42 mm");
  click("Outer wall width");
  fireEvent.click(screen.getByRole("checkbox", { name: "Automatic" }));
  click("Apply");
  await value("Outer wall width", "Automatic");
  expect(model.plans.process("plate1")?.plate).toEqual({ width: 0 });
  click("Return to model");
  await page.updateComplete;
  expect(button("Plate 1").getAttribute("aria-pressed")).toBe("true");
  expect(screen.queryByRole("button", { name: "Outer wall width" })).toBeNull();
});

test("a disabled search result leads to its controlling toggle; a conflicting reset is refused", async () => {
  const { page, model } = await mount();
  await value("Support mode", "Off");
  find("support style");
  await page.updateComplete;
  click("Style");
  await page.updateComplete;
  click("Requires Support mode: On");
  await page.updateComplete;
  expect(document.activeElement).toBe(button("Support mode"));
  click("Support mode");
  fireEvent.click(screen.getByRole("checkbox", { name: "Support mode" }));
  click("Apply");
  await value("Support mode", "On");
  click("Style");
  fireEvent.change(screen.getByRole("combobox", { name: "Style" }), { target: { value: "Tree" } });
  click("Apply");
  await value("Style", "Tree");
  click("Reset Support mode");
  expect((await screen.findByRole("alert")).hidden).toBe(false);
  expect(model.plans.process("plate1")?.global).toEqual({ support: true, style: "Tree" });
});

test("a rejected proposal keeps focus in the dialog for correction without consuming an undo step", async () => {
  const { model } = await mount();
  await value("Wall loops", "2");
  click("Wall loops");
  enter("Wall loops", "3");
  click("Apply");
  await value("Wall loops", "3");
  const stamp = model.editStamp;
  click("Wall loops");
  click("Apply");
  expect((await screen.findByRole("alert")).hidden).toBe(false);
  expect(model.editStamp).toBe(stamp);
  expect(document.activeElement).toBe(screen.getByRole("spinbutton", { name: "Wall loops" }));
  enter("Wall loops", "4");
  click("Apply");
  await value("Wall loops", "4");
  click("Undo");
  await value("Wall loops", "3");
});

test("a new bound field uses Full menu rows and search without exposing unqualified settings", async () => {
  const { page } = await mount();
  await value("Wall loops", "2");
  find("unverified");
  await page.updateComplete;
  expect(page.querySelector("[data-no-settings]")?.getAttribute("role")).toBe("status");
  click("Clear search");
  await page.updateComplete;
  expect(document.activeElement).toBe(search());
  find("unsupported edge speed");
  await page.updateComplete;
  click(extra);
  await value(extra, "12 mm/s");
  expect(button("Motion").classList.contains("chip")).toBe(false);
  click("Strength");
  await page.updateComplete;
  expect(document.activeElement).toBe(button("Wall loops"));
  find("unknown");
  await page.updateComplete;
  fireEvent.keyDown(search(), { key: "Escape" });
  await page.updateComplete;
  expect(button("Full").getAttribute("aria-pressed")).toBe("true");
  click("Collapse");
  await page.updateComplete;
  expect(screen.queryByRole("searchbox", { name: "Search settings" })).toBeNull();
  click("Standard");
  await value("Wall loops", "2");
});

test("an unavailable engine explains recovery without displaying editable values", async () => {
  const { model, page } = await mount(fields, false);
  await waitFor(() => expect(page.querySelector('[data-error="disabled"]')?.getAttribute("role")).toBe("status"));
  click("Retry");
  await page.updateComplete;
  await waitFor(() => expect(page.querySelector('[data-error="disabled"]')?.getAttribute("role")).toBe("status"));
  expect(model.plans.process("plate1")?.global).toEqual({});
});

test("a reviewed build with no matching fields cannot accidentally expose adapter controls", async () => {
  const { page } = await mount([]);
  await waitFor(() => expect(page.querySelector('[data-error="qualification"]')?.getAttribute("role")).toBe("status"));
  expect(screen.queryByRole("button", { name: "Wall loops" })).toBeNull();
});
