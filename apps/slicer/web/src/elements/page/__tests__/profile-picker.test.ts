import { afterEach, beforeEach, expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { IDBFactory } from "fake-indexeddb";
import { mesh, plateProject } from "../../../open/__tests__/plate-project";
import { targetModel } from "../../../physical-target/selection";
import { personalProfiles } from "../../../profiles/personal";
import { SlicerPage } from "../page";
import { collars } from "./print-settings-collars";
import { profileHost } from "./profile-host";

if (!customElements.get("slicer-page")) customElements.define("slicer-page", SlicerPage);
const original = { Blob: globalThis.Blob, indexedDB: globalThis.indexedDB };
const cleanup: (() => void)[] = [];
beforeEach(() => {
  Object.assign(globalThis, { Blob: NativeBlob, indexedDB: new IDBFactory() });
});
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  Object.assign(globalThis, original);
});

type Host = Awaited<ReturnType<typeof profileHost>>;
async function setup(options: Parameters<typeof profileHost>[1] = {}, file?: Blob) {
  const host = await profileHost(file ?? (await collars()), options);
  cleanup.push(host.close);
  return host;
}

const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const dialog = () => within(screen.getByRole("dialog"));
const engine = /^Engine:/;

async function mount(host: Host) {
  document.body.append(host.page);
  if (host.model.shown.status === "ready" && host.model.shown.warnings) {
    await waitFor(() => expect(button("Continue with warnings").getAttribute("aria-disabled")).toBe("false"));
    click("Continue with warnings");
  }
  await waitFor(() => expect(button(engine).disabled).toBe(false));
}

async function selected(host: Host, entry: Host["stock"]) {
  await waitFor(() => expect(host.model.plans.read("plate1")?.selection).toEqual(entry.row.selection));
  await host.page.updateComplete;
}

async function choose(host: Host) {
  await mount(host);
  click(engine);
  fireEvent.click(dialog().getByRole("button", { name: /^Example .*Balanced · PLA/ }));
  click("Use printer profile");
  await selected(host, host.stock);
}

function edits({ model, stock }: Host) {
  const plate = "plate1";
  model.plans.stageProcess({ plate, target: stock.entry, scope: "global", key: "walls", value: 3 })?.();
  model.plans.configure(plate, stock.row.selection, {
    distributionId: "one",
    machine: {},
    process: { walls: 4 },
    local: { i0: { walls: 2 } },
    filaments: [{}],
  });
}

test("listing never opens packages or chooses a server and a canceled switch preserves all scopes", async () => {
  const host = await setup();
  await mount(host);
  const { model, reads } = host;
  const stamp = model.editStamp;
  click(engine);
  fireEvent.click(dialog().getByRole("button", { name: /^Example .*Balanced · PLA/ }));
  click("Cancel");
  expect(model.editStamp).toBe(stamp);
  expect(reads).toEqual([]);
  expect(document.activeElement).toBe(button(engine));
  click(engine);
  fireEvent.click(dialog().getByRole("button", { name: /^Example .*Balanced · PLA/ }));
  click("Use printer profile");
  await selected(host, host.stock);
  expect(new Set(reads)).toEqual(new Set(["one"]));
  edits(host);
  await host.page.updateComplete;
  const before = model.editStamp;
  click("Global process profile: Balanced");
  fireEvent.click(dialog().getByRole("button", { name: /^Fine/ }));
  click("Cancel");
  expect(model.editStamp).toBe(before);
  click("Global process profile: Balanced");
  fireEvent.click(dialog().getByRole("button", { name: /^Fine/ }));
  click("Keep edits");
  await selected(host, host.fine);
  expect(model.plans.process("plate1")).toEqual({ global: { walls: 3 }, plate: { walls: 4 } });
  expect(model.plans.read("plate1")?.overrides?.local).toEqual({ i0: { walls: 2 } });
  click("Undo");
  await selected(host, host.stock);
  click("Global process profile: Balanced");
  fireEvent.click(dialog().getByRole("button", { name: /^Fine/ }));
  click("Use profile values");
  await selected(host, host.fine);
  expect(model.plans.process("plate1")).toEqual({ global: {}, plate: { walls: 4 } });
  click("Review print settings");
  await waitFor(() => expect(button("Wall loops").textContent).toBe("1"));
});

test("changing the numbered filament preserves its tool; changing engines and back restores the exact selection", async () => {
  const host = await setup();
  await choose(host);
  click("Machine: A1 machine");
  expect(dialog().getAllByRole("button", { name: /^A1 machine/ })).toHaveLength(3);
  click("Cancel");
  click("Filament 1: PLA");
  fireEvent.click(dialog().getByRole("button", { name: /^PETG/ }));
  click("Use profile values");
  await selected(host, host.material);
  expect(host.model.plans.read("plate1")?.edits.materials).toEqual([0]);
  click(engine);
  fireEvent.click(dialog().getByRole("button", { name: /^Other/ }));
  click("Use printer profile");
  await selected(host, host.other);
  click(engine);
  fireEvent.click(dialog().getByRole("button", { name: /^Example .*Balanced · PETG/ }));
  click("Use printer profile");
  await selected(host, host.material);
  expect(button("Filament 1: PETG").disabled).toBe(false);
});

test("a disabled pin stays selected and editable without loading; only an explicit alternate can replace it", async () => {
  const host = await setup({ enabled: ["two"] });
  host.model.plans.select("plate1", host.stock.row.selection);
  await mount(host);
  expect(host.page.querySelector("[data-profile-error]")?.getAttribute("data-profile-error")).toBe("disabled");
  expect(screen.getByRole("link", { name: "Settings → Slicer" }).getAttribute("href")).toBe(
    "/settings?category=slicer",
  );
  expect(button("Machine: A1 machine").disabled).toBe(true);
  expect(host.reads).toEqual([]);
  expect(host.model.plans.read("plate1")?.selection).toEqual(host.stock.row.selection);
  click(engine);
  fireEvent.click(dialog().getByRole("button", { name: /^Other/ }));
  click("Use printer profile");
  await selected(host, host.other);
  expect(new Set(host.reads)).toEqual(new Set(["two"]));
});

test("routing saves tool and support choices together, and both assignment entry points follow the occurrence", async () => {
  const host = await setup({ pair: true });
  await choose(host);
  const { model, page } = host;
  click("Material routing");
  const route = within(await screen.findByRole("dialog", { name: "Material routing · Plate 1" }));
  fireEvent.change(route.getByRole("combobox", { name: /Tool for filament 2/ }), { target: { value: "0" } });
  fireEvent.change(route.getByRole("combobox", { name: "Support interface" }), { target: { value: "1" } });
  click("Done");
  await page.updateComplete;
  expect(model.plans.read("plate1")?.edits).toEqual({
    materials: [0, 0],
    layerHeights: [],
    supports: { body: null, contact: 1 },
  });
  click("Plates & parts");
  fireEvent.click(await screen.findByRole("button", { name: "Assign filament to Collar 2" }));
  fireEvent.click(await screen.findByRole("button", { name: /^Filament 2 · PETG/ }));
  await page.updateComplete;
  expect(button("Assign filament to Collar 2").textContent).toBe("2 · PETG");
  expect(button("Assign filament to Collar 1").textContent).toBe("1 · PLA");
  click("Select Collar 2");
  await page.updateComplete;
  click("Paint · Color");
  const selected = await screen.findByRole("button", { name: /^Filament 2 · PETG/ });
  expect(selected.getAttribute("aria-current")).toBe("true");
  click("Cancel");
  click("Undo");
  await page.updateComplete;
  expect(button("Assign filament to Collar 2").textContent).toBe("1 · PLA");
  click("Undo");
  await page.updateComplete;
  expect(model.plans.read("plate1")?.edits).toEqual({ materials: [0, 1], layerHeights: [] });
});

test("routing waits for qualified metadata and retry never installs a changed build", async () => {
  const host = await setup({ pair: true });
  await choose(host);
  const { model, page, stock } = host;
  const stamp = model.editStamp;
  const original = stock.engine;
  stock.engine = { ...original, selection: { ...original.selection, format: "other" } };
  click("Material routing");
  await screen.findByRole("alert");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(model.editStamp).toBe(stamp);
  stock.engine = original;
  click("Material routing");
  await screen.findByRole("dialog", { name: /Material routing/ });
  click("Back");
  stock.engine = { ...original, features: [] };
  page.requestUpdate();
  await page.updateComplete;
  expect(screen.queryByRole("button", { name: "Material routing" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Paint · Color" })).toBeNull();
  expect(model.editStamp).toBe(stamp);
});

test("a preferred build is offered on a new plate, never substituted for a missing pin", async () => {
  const host = await setup();
  await mount(host);
  const stamp = host.model.editStamp;
  click("Use preferred · Example");
  click("Cancel");
  expect(host.model.editStamp).toBe(stamp);
  click("Use preferred · Example");
  click("Use printer profile");
  await selected(host, host.stock);
  expect(screen.queryByRole("button", { name: "Use preferred · Example" })).toBeNull();
  const missing = { ...host.stock.row.selection, key: "missing-build" };
  host.model.plans.select("plate1", missing);
  await host.page.updateComplete;
  expect(host.page.querySelector("[data-profile-error]")?.getAttribute("data-profile-error")).toBe("build");
  expect(host.model.plans.read("plate1")?.selection).toEqual(missing);
  expect(screen.queryByRole("button", { name: "Use preferred · Example" })).toBeNull();
});

test("restoring a previous process explicitly resolves a conflict without overwriting either exception", async () => {
  const host = await setup();
  await choose(host);
  const { model, fine, stock } = host;
  model.plans.select("plate1", fine.row.selection);
  model.plans.stageProcess({ plate: "plate1", target: fine.entry, scope: "plate", key: "walls", value: 2 })?.();
  model.plans.select("plate1", stock.row.selection);
  edits(host);
  await host.page.updateComplete;
  click("Global process profile: Balanced");
  fireEvent.click(dialog().getByRole("button", { name: /^Fine/ }));
  click("Keep edits");
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("conflict");
  expect(model.plans.process("plate1")?.plate).toEqual({ walls: 4 });
  click("Restore saved settings");
  await selected(host, fine);
  expect(model.plans.process("plate1")?.plate).toEqual({ walls: 2 });
});

test("hardware filtering does not suggest a preferred profile for another printer", async () => {
  const host = await setup();
  host.model.setPhysicalTarget({ modelId: "snapmaker-u1", nozzleId: null, surfaceId: null });
  await mount(host);
  expect(host.page.querySelector("[data-profile-error]")?.getAttribute("data-profile-error")).toBe("printer");
  expect(screen.queryByRole("button", { name: "Use preferred · Example" })).toBeNull();
  expect(host.reads).toEqual([]);
});

test("a nozzle mismatch refuses every incompatible combination and recovers without changing the plate", async () => {
  const host = await setup();
  await choose(host);
  const nozzle = targetModel("bambu-a1")?.nozzles.find((item) => item.diameterMicrons === 600);
  if (!nozzle) throw new Error("Missing test nozzle");
  host.model.setPhysicalTarget({ modelId: "bambu-a1", nozzleId: nozzle.id, surfaceId: null });
  await host.page.updateComplete;
  expect(host.page.querySelector("[data-profile-error]")?.getAttribute("data-profile-error")).toBe("nozzle");
  click(engine);
  expect(dialog().getByRole("alert").hidden).toBe(false);
  expect(dialog().queryAllByRole("button", { name: /^Example/ })).toHaveLength(0);
  click("Cancel");
  host.model.setPhysicalTarget(null);
  await host.page.updateComplete;
  expect(button("Global process profile: Balanced").disabled).toBe(false);
  expect(host.model.plans.read("plate1")?.selection).toEqual(host.stock.row.selection);
});

test("loss of a listed build before confirmation cannot commit a different digest", async () => {
  const host = await setup();
  await choose(host);
  const before = host.model.editStamp;
  click("Global process profile: Balanced");
  fireEvent.click(dialog().getByRole("button", { name: /^Fine/ }));
  host.distributions.delete("one");
  click("Use profile values");
  const alert = await screen.findByRole("alert");
  expect(alert.hasAttribute("data-error")).toBe(true);
  expect(host.model.editStamp).toBe(before);
  click("Cancel");
});

test("Save as stores only the verified Global values and reuses them without touching local overrides", async () => {
  const host = await setup({ remembered: true });
  await choose(host);
  edits(host);
  await host.page.updateComplete;
  const save = () => {
    click("Save as…");
    fireEvent.input(screen.getByLabelText("Profile name"), { target: { value: "My walls" } });
    click("Save profile");
  };
  const stamp = host.model.editStamp;
  save();
  await waitFor(() => expect(host.page.querySelector("dialog[open]")?.getAttribute("aria-label")).toBeUndefined());
  expect(host.model.editStamp).toBe(stamp);
  const stored = await personalProfiles(host.runtime, host.stock.row.selection, host.model.signal);
  expect(stored).toEqual([{ name: "My walls", global: { walls: 3 } }]);
  save();
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("duplicate");
  click("Cancel");
  host.model.plans.stageProcess({
    plate: "plate1",
    target: host.stock.entry,
    scope: "global",
    key: "walls",
    value: 2,
  })?.();
  await host.page.updateComplete;
  click("Global process profile: Balanced");
  fireEvent.click(await screen.findByRole("button", { name: "My walls" }));
  click("Use personal profile");
  await waitFor(() => expect(host.model.plans.process("plate1")?.global).toEqual({ walls: 3 }));
  expect(host.model.plans.read("plate1")?.overrides?.local).toEqual({ i0: { walls: 2 } });
});

test("a shared browser cannot save personal profiles", async () => {
  const host = await setup();
  await choose(host);
  click("Save as…");
  expect(dialog().queryByRole("textbox")).toBeNull();
  expect(dialog().getByRole("status").hidden).toBe(false);
  click("Cancel");
});

test("only a compatible source generator is suggested for a foreign file; it grants no authority", async () => {
  const root = `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
    <metadata name="Application">PrusaSlicer 2.9.2</metadata>
    <resources>${mesh(7, "")}</resources><build><item objectid="7"/><item objectid="7"/><item objectid="7"/></build></model>`;
  const host = await setup({}, await plateProject("", "", { "3D/a.model": root }));
  await mount(host);
  click("Review source engine");
  expect(dialog().getByRole("button", { name: "Use printer profile" }).isConnected).toBe(true);
  expect(dialog().getByText("Other 1 · 1 · This device").isConnected).toBe(true);
  expect(host.model.plans.read("plate1")?.selection).toBeNull();
  expect(host.reads).toEqual([]);
});
