import { afterEach, beforeEach, expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import type { EngineDescription, Setting } from "@prism3d/slicer-sdk/protocol";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { twoPlates } from "../../../local/__tests__/jobs-fixture";
import { available, catalog, description } from "../../../local/__tests__/metadata";
import { describeLocal } from "../../../local/plate";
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

async function mount(entries = fields, enabled = true) {
  const model = await twoPlates();
  const engine: EngineDescription = { ...description, settings: rules };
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
  return { page, model, lifetime };
}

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
  expect(screen.getByRole("alert").textContent).toContain("valid value");
  const field = screen.getByRole("spinbutton", { name: "Wall loops" });
  expect(document.activeElement).toBe(field);
  expect(field.getAttribute("aria-invalid")).toBe("true");
  enter("Wall loops", "3");
  click("Cancel");
  expect(document.activeElement).toBe(opener);
  expect(model.editStamp).toBe(stamp);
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
  expect(screen.getByRole("alert").textContent).toContain("valid value");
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
  expect((await screen.findByRole("alert")).textContent).toContain("reset");
  expect(model.plans.process("plate1")?.global).toEqual({ support: true, style: "Tree" });
});

test("a new bound field uses Full menu rows and search without exposing unqualified settings", async () => {
  const { page } = await mount();
  await value("Wall loops", "2");
  find("unverified");
  await page.updateComplete;
  expect(screen.getByText(/No settings found/).isConnected).toBe(true);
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
  expect((await screen.findByText(/Enable the saved engine/)).isConnected).toBe(true);
  click("Retry");
  await page.updateComplete;
  expect((await screen.findByText(/Enable the saved engine/)).isConnected).toBe(true);
  expect(model.plans.process("plate1")?.global).toEqual({});
});

test("a reviewed build with no matching fields cannot accidentally expose adapter controls", async () => {
  await mount([]);
  expect((await screen.findByText(/No print settings are verified/)).isConnected).toBe(true);
  expect(screen.queryByRole("button", { name: "Wall loops" })).toBeNull();
});
