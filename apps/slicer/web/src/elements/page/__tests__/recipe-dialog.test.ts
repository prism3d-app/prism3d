import { afterEach, beforeEach, expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { EDITABLE_PATH } from "../../../import/editable-manifest";
import { mesh, plate, plateProject } from "../../../open/__tests__/plate-project";
import { a1, useGeneric } from "../../../profiles/__tests__/generic";
import { SlicerPage } from "../page";
import { collars } from "./print-settings-collars";
import { profileHost } from "./profile-host";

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

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const dialog = (name: string | RegExp) => screen.findByRole("dialog", { name });
const local = "Slice on this device";
const enabled = (name: string) => !screen.getByRole<HTMLButtonElement>("button", { name }).disabled;
const item = (key: string, value: string) => `<metadata key="${key}" value="${value}"/>`;

async function source(region = false, large = false) {
  const field = region ? `<volume firstid="0" lastid="0">${item("sparse_infill_density", "35%")}</volume>` : "";
  const part = `<object id="7">${item("name", "Collar")}${item("wall_loops", "4")}${field}</object>`;
  const first = plate(1, [0]).replace("<plate>", `<plate>${item("wall_loops", "5")}`);
  return plateProject("", "", {
    "3D/a.model": `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
      <metadata name="Application">PrusaSlicer-2.9.2</metadata>
      <resources>${mesh(7, "")}</resources>
      <build><item objectid="7"/></build></model>`,
    "Metadata/model_settings.config": `<config>${part}${first}</config>`,
    "Metadata/project_settings.config": JSON.stringify({
      wall_loops: "3",
      outer_wall_line_width: large ? "1".repeat(150) : "0.42",
      scarf_joint_seam: "contour",
      machine_start_gcode: "G28",
      flush_volumes_matrix: [0, 75, 45, 0],
    }),
  });
}

type Host = Awaited<ReturnType<typeof profileHost>>;
async function open(file: Blob, options?: Parameters<typeof profileHost>[1]) {
  const host = await profileHost(file, options);
  cleanup.push(host.close);
  document.body.append(host.page);
  if (host.model.shown.status === "ready" && host.model.shown.warnings) {
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Continue with warnings" }).getAttribute("aria-disabled")).toBe(
        "false",
      ),
    );
    click("Continue with warnings");
  }
  return host;
}

async function switchTo(host: Host, id: "stock" | "other") {
  click(/^Engine:/);
  const picker = within(await dialog("Choose a browser engine"));
  fireEvent.click(picker.getByRole("button", { name: id === "stock" ? /^Example .*Balanced · PLA/ : /^Other/ }));
  click("Use printer profile");
  await waitFor(() => expect(host.model.plans.read("plate1")?.selection).toEqual(host[id].row.selection));
}

test("matching settings are staged at the original scope, without matching the generator or loading a package on open", async () => {
  const host = await open(await source());
  const { model, reads } = host;
  const before = model.editStamp;
  const prompt = await dialog("Settings from Example.3mf");
  expect(prompt.querySelector('[data-scope="part"] strong')?.textContent).toBe("4");
  expect(prompt.querySelector('[data-scope="plate"] strong')?.textContent).toBe("5");
  expect(within(prompt).getByText("0.42 mm").isConnected).toBe(true);
  expect(within(prompt).getByText(/Original retained/).isConnected).toBe(true);
  expect(within(prompt).getByText(/75, 45/).isConnected).toBe(true);
  expect(within(prompt).queryByText(/G28/)).toBeNull();
  expect(reads).toEqual([]);
  click("Review Other");
  expect(within(prompt).getByRole("button", { name: "Keep Other" }).isConnected).toBe(true);
  click("Cancel");
  expect(model.editStamp).toBe(before);
  click("Use preferred · Example");
  click("Keep Example");
  await waitFor(() =>
    expect(model.plans.process("plate1")).toEqual({ global: { walls: 3, outer: 0.42 }, plate: { walls: 5 } }),
  );
  expect(model.plans.read("plate1")?.overrides?.local).toEqual({ i0: { walls: 4 } });
  expect(new Set(reads)).toEqual(new Set(["one"]));
  click(/^Engine:/);
  click("Review effective settings");
  await waitFor(() => expect(screen.getByText("Global · 3").isConnected).toBe(true));
  click("Close");
  await switchTo(host, "other");
  expect(model.plans.process("plate1")).toEqual({ global: { walls: 3, external: 0.42 }, plate: { walls: 5 } });
  expect(model.plans.read("plate1")?.overrides?.local).toEqual({ i0: { walls: 4 } });
  model.plans.stageProcess({ plate: "plate1", target: host.other.entry, scope: "plate", key: "walls", value: 6 })?.();
  await host.page.updateComplete;
  await switchTo(host, "stock");
  expect(model.plans.process("plate1")?.plate).toEqual({ walls: 5 });
  await switchTo(host, "other");
  expect(model.plans.process("plate1")?.plate).toEqual({ walls: 6 });
});

test("accepting the first profile uses scoped draft edits without replacing unrelated 3MF settings", async () => {
  const { model, page } = await open(await source());
  await dialog("Settings from Example.3mf");
  click("Cancel");
  useGeneric(model);
  expect(model.plans.changeDraft("plate1", "global", "walls", 2)).toBe("changed");
  expect(model.plans.changeDraft("plate1", "plate", "walls", 6)).toBe("changed");
  await page.updateComplete;
  click("Use preferred · Example");
  const preview = await dialog(/^Before using Example/);
  await waitFor(() => expect(preview.querySelector("[data-profile-differences]")).not.toBeNull());
  expect(model.plans.read("plate1")?.selection).toBeNull();
  click("Use this engine");
  await waitFor(() =>
    expect(model.plans.process("plate1")).toEqual({ global: { walls: 2, outer: 0.42 }, plate: { walls: 6 } }),
  );
  expect(model.plans.read("plate1")?.overrides?.local).toEqual({ i0: { walls: 4 } });
});

test("changing the diameter never silently rebinds edited values; undo restores the original base", async () => {
  const { model, page, reads } = await open(await collars());
  model.setPhysicalTarget(a1);
  await page.updateComplete;
  const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Project filament" });
  fireEvent.change(select, { target: { value: "pla" } });
  await page.updateComplete;
  expect(screen.getByRole("button", { name: "Wall loops" }).textContent).toBe("2");
  expect(model.plans.changeDraft("plate1", "global", "walls", 3)).toBe("changed");
  await page.updateComplete;
  expect(select.disabled).toBe(true);
  fireEvent.change(select, { target: { value: "petg" } });
  expect(select.value).toBe("pla");
  const setup = model.printSetup;
  model.setPhysicalTarget({ ...a1, nozzleId: "diameter:600" });
  await page.updateComplete;
  expect(page.querySelector("[data-no-profile]")).not.toBeNull();
  expect(page.querySelector("[data-process-field]")).toBeNull();
  expect(model.printSetup).toEqual(setup);
  model.command({ type: "undo" });
  await page.updateComplete;
  expect(screen.getByRole("button", { name: "Wall loops" }).textContent).toBe("3");
  expect(reads).toEqual([]);
});

test("an incompatible engine review cannot change the material, edits or native selection", async () => {
  const { model, page, reads } = await open(await collars());
  model.setPhysicalTarget(a1);
  model.selectMaterial("petg");
  model.plans.changeDraft("plate1", "plate", "walls", 5);
  await page.updateComplete;
  const stamp = model.editStamp;
  fireEvent.click(await screen.findByRole("button", { name: "Use preferred · Example" }));
  const preview = await dialog(/^Before using Example/);
  expect((await within(preview).findByRole("alert")).getAttribute("data-error")).toBe("incompatible");
  click("Keep editing");
  expect(model.editStamp).toBe(stamp);
  expect(model.plans.read("plate1")?.selection).toBeNull();
  expect(model.plans.draft("plate1")?.plate).toEqual({ walls: 5 });
  expect(reads).toEqual([]);
});

test("an unknown saved snapshot preserves the edits but cannot bind to today's matching setup", async () => {
  const parts = [0, 1, 2].map((item) => ({ item, object: 7, locked: false, source: 0 }));
  const printSetup = { materialId: "pla", snapshot: "unrecognized release" };
  const manifest = {
    version: 1,
    nextPlate: 2,
    nextCopy: 1,
    origins: [{ name: "Original.3mf" }],
    plates: [{ id: "plate1", name: null, locked: false, plan: null, parts, draftProcess: { walls: 5 } }],
    physicalTarget: a1,
    printSetup,
    draftProcess: { walls: 3 },
  };
  const file = await plateProject(mesh(7, ""), "", { [EDITABLE_PATH]: JSON.stringify(manifest) });
  const { model, page, reads } = await open(file);
  await screen.findByRole("button", { name: "Use preferred · Example" });
  expect(page.querySelector("[data-process-field]")).toBeNull();
  expect(page.querySelector("[data-no-profile]")).not.toBeNull();
  expect(model.printSetup).toEqual(printSetup);
  expect(model.plans.draft("plate1")).toEqual({ global: { walls: 3 }, plate: { walls: 5 } });
  expect(model.plans.changeDraft("plate1", "global", "walls", 2)).toBe("invalid");
  expect(model.plans.read("plate1")?.selection).toBeNull();
  expect(model.command({ type: "rename-plate", plate: "plate1", name: "Still editable" })).toBe(true);
  expect(reads).toEqual([]);
});

test("review shows changes to inherited width, unsupported overlap and scoped part overrides before acceptance", async () => {
  const { model, page } = await open(await collars());
  useGeneric(model);
  const ref = (await model.items("plate1", 0))?.[0]?.ref;
  if (!ref) throw new Error("Missing collar");
  model.plans.changeDraft("plate1", ref, "walls", 4);
  await page.updateComplete;
  fireEvent.click(await screen.findByRole("button", { name: "Use preferred · Example" }));
  const preview = await dialog(/^Before using Example/);
  await within(preview).findByText("Outer wall width: 0.42 mm becomes Automatic.");
  expect(within(preview).getByText("Wall overlap: 15% of wall inset · Not applied").isConnected).toBe(true);
  expect(preview.querySelector('[data-scope="part"] strong')?.textContent).toBe("4");
  click("Use this engine");
  await waitFor(() => expect(model.plans.read("plate1")?.overrides?.local).toEqual({ i0: { walls: 4 } }));
  expect(model.plans.process("plate1")).toEqual({ global: {}, plate: {} });
});

test("an unsupported region prevents confirmation without discarding the plate or flattening it", async () => {
  const { model, reads } = await open(await source(true));
  const before = model.editStamp;
  const review = await dialog("Keep the original region");
  expect(review.querySelector('[data-scope="region"] strong')?.textContent).toBe("35%");
  expect(within(review).queryByRole("button", { name: /Keep Example/ })).toBeNull();
  click("Keep editing");
  expect(model.editStamp).toBe(before);
  expect(model.plans.read("plate1")?.selection).toBeNull();
  expect(screen.queryByRole("button", { name: local })).toBeNull();
  expect(model.command({ type: "rename-plate", plate: "plate1", name: "Still editable" })).toBe(true);
  expect(reads).toEqual([]);
});

test("truncation never applies the visible subset", async () => {
  const { model, reads } = await open(await source(false, true));
  const prompt = await dialog("Settings from Example.3mf");
  expect(within(prompt).getByRole("alert").isConnected).toBe(true);
  click("Keep editing");
  expect(model.plans.read("plate1")?.selection).toBeNull();
  expect(reads).toEqual([]);
});

async function saved() {
  const host = await open(await collars());
  await screen.findByRole("button", { name: "Use preferred · Example" });
  await switchTo(host, "other");
  host.model.plans.stageProcess({
    plate: "plate1",
    target: host.other.entry,
    scope: "global",
    key: "walls",
    value: 3,
  })?.();
  const written = await host.model.writeEditable();
  if (written.status !== "ready") throw new Error(JSON.stringify(written));
  host.page.remove();
  return written.file;
}

test("offline retry and cancellation revalidate the saved pin without changing history or adopting the preferred profile", async () => {
  let offline = true;
  const gate = Promise.withResolvers<void>();
  let pending = true;
  const host = await open(await saved(), {
    async beforeProfiles() {
      if (pending) await gate.promise;
      if (offline) throw new Error("Offline");
    },
  });
  const { model, reads } = host;
  const before = model.editStamp;
  const recheck = "Recheck saved profile";
  await screen.findByRole("button", { name: recheck });
  expect(enabled(local)).toBe(false);
  expect(reads).toEqual([]);
  click(recheck);
  await waitFor(() => expect(reads).toHaveLength(1));
  click("Cancel");
  pending = false;
  gate.resolve();
  expect(enabled(local)).toBe(false);
  click(recheck);
  const refusal = await dialog("Profile not changed");
  expect(within(refusal).getByRole("alert").getAttribute("data-error")).toBe("unavailable");
  offline = false;
  click("Retry");
  await screen.findByText("Saved profile verified");
  expect(enabled(local)).toBe(true);
  expect(model.editStamp).toBe(before);
  expect(model.history.undo).toBe(false);
  expect(model.plans.process("plate1")?.global).toEqual({ walls: 3 });
  expect(new Set(reads)).toEqual(new Set(["two"]));
});

test("an empty release shows the original distribution and never enables a missing pin", async () => {
  const host = await open(await saved());
  host.page.remove();
  const page = new SlicerPage();
  page.runtime = host.runtime;
  cleanup.push(() => page.remove());
  document.body.append(page);
  await screen.findByRole("link", { name: "Settings → Slicer" });
  expect(page.querySelector('[data-profile-error="build"] bdi')?.textContent).toBe("two");
  expect(enabled(local)).toBe(false);
  expect(host.reads).toEqual([]);
});

test("a disabled saved engine can be recovered by explicit reselection only", async () => {
  const host = await open(await saved(), { enabled: ["one"] });
  await screen.findByRole("link", { name: "Settings → Slicer" });
  await waitFor(() =>
    expect(host.page.querySelector("[data-profile-error]")?.getAttribute("data-profile-error")).toBe("disabled"),
  );
  expect(host.reads).toEqual([]);
  expect(host.model.plans.read("plate1")?.selection).toEqual(host.other.row.selection);
  await switchTo(host, "stock");
  expect(host.model.plans.process("plate1")?.global).toEqual({ walls: 3 });
  expect(new Set(host.reads)).toEqual(new Set(["one"]));
});

test("withdrawn and missing saved builds keep their original selection, even with another enabled default", async () => {
  const host = await open(await saved());
  const { page, distributions, model, other } = host;
  await screen.findByRole("button", { name: "Recheck saved profile" });
  const current = distributions.get("two");
  if (!current) throw new Error("Missing fixture");
  const before = model.editStamp;
  for (const reason of ["approval", "build", "missing"]) {
    const builds = reason === "build" ? [] : current.builds.map((row) => ({ ...row, approved: false }));
    if (reason === "missing") distributions.delete("two");
    else distributions.set("two", { ...current, builds });
    page.requestUpdate();
    await page.updateComplete;
    expect(page.querySelector("[data-profile-error]")?.getAttribute("data-profile-error")).toBe(reason);
    expect(enabled(local)).toBe(false);
    expect(model.editStamp).toBe(before);
    expect(model.plans.read("plate1")?.selection).toEqual(other.row.selection);
  }
  expect(host.reads).toEqual([]);
  distributions.set("two", current);
  page.requestUpdate();
  await page.updateComplete;
  expect(enabled(local)).toBe(false);
  click(/^Engine:/);
  fireEvent.click(within(await dialog("Choose a browser engine")).getByRole("button", { name: /^Other/ }));
  await screen.findByText("Saved profile verified");
  expect(enabled(local)).toBe(true);
  expect(model.editStamp).toBe(before);
});
