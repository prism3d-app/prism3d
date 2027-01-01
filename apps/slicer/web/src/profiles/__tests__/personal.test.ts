import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { BrowserRuntime, type Session } from "@prism3d/shared/runtime";
import { IDBFactory, IDBIndex, IDBObjectStore } from "fake-indexeddb";
import { mesh, plateProject } from "../../open/__tests__/plate-project";
import { selectionKey } from "../../open/editor-plan";
import { ModelReader } from "../../open/model-reader";
import { personalProfiles, savePersonal } from "../personal";

const selection = { distributionId: "fixture", key: "exact-build-target-profiles", slots: 1 };
const target = {
  selection,
  settings: [
    { scope: "process", key: "walls", type: "number", min: 0, max: 8, unit: "count" },
    { scope: "process", key: "supports", type: "boolean" },
    { scope: "process", key: "pattern", type: "choice", choices: ["lines", "grid"] },
  ],
} as const;
const edit = { scope: "global", plate: "plate1", target, key: "walls", value: 3 } as const;
const saved = { status: "saved" } as const;
const stale = { status: "refused", reason: "stale" } as const;
const signal = new AbortController().signal;
const original = globalThis.indexedDB;
const runtimes: BrowserRuntime[] = [];

beforeEach(() => {
  Object.assign(globalThis, { indexedDB: new IDBFactory() });
});

afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.openWork.end();
  Object.assign(globalThis, { indexedDB: original });
});

function session(profile = "maker"): Session {
  return { epoch: 1, remembered: true, access: { role: "user", printer_ids: [], profile, version: 1 } };
}

function browser(profile = "maker", ingressPath = "/shop", apiBase = "/api/slicer/") {
  const runtime = new BrowserRuntime({
    installed: [{ id: "slicer", apiBase }],
    ingressPath,
    fetch: async () => {
      throw new Error("Personal profiles must not make a network request");
    },
  });
  runtime.setSession(session(profile));
  runtimes.push(runtime);
  return runtime;
}

async function editor(runtime = browser()) {
  const file = await plateProject(mesh(7, ""), "", {
    "Metadata/project_settings.config": JSON.stringify({ walls: 8, filament_colour: ["#ff0000"], start_gcode: "G28" }),
  });
  const model = ModelReader.forRuntime(runtime).open("fixture.3mf", file);
  expect(await model.opened).toMatchObject({ status: "ready" });
  expect(model.plans.select("plate1", selection)).toBe(true);
  const save = (name: string, cancel = signal) => savePersonal(runtime, model, "plate1", name, cancel);
  return { model, runtime, save };
}

function listed(runtime: BrowserRuntime) {
  return personalProfiles(runtime, selection, signal);
}

function result<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

test("Save as keeps only the exact base and explicit Global values, including an empty named copy", async () => {
  const { runtime, model, save } = await editor();
  const { plans } = model;
  expect(
    plans.configure("plate1", selection, {
      distributionId: selection.distributionId,
      machine: { fan: true },
      process: { walls: 5, supports: true },
      filaments: [{ heat: 220 }],
      local: { i0: { walls: 7 } },
    }),
  ).toBe(true);
  expect(plans.edit("plate1", { materials: [2], layerHeights: [{ z: 1, height: 0.2 }] })).toBe(true);
  expect(await save("  Copy  ")).toEqual(saved);
  expect(plans.stageProcess({ ...edit, value: 0 })?.()).toBe(true);
  expect(plans.stageProcess({ ...edit, key: "supports", value: false })?.()).toBe(true);
  expect(plans.stageProcess({ ...edit, key: "pattern", value: "lines" })?.()).toBe(true);
  const before = plans.read("plate1");
  const stamp = model.editStamp;
  expect(await save("Fine")).toEqual(saved);
  expect(model.editStamp).toBe(stamp);
  expect(plans.read("plate1")).toEqual(before);
  expect(plans.stageProcess(edit)?.()).toBe(true);
  const global = { walls: 0, supports: false, pattern: "lines" };
  const copies = [
    { name: "Copy", global: {} },
    { name: "Fine", global },
  ];
  expect(await listed(runtime)).toEqual(copies);
  const db = await result(indexedDB.open("prism3d-slicer-profiles"));
  try {
    const rows: unknown[] = await result(db.transaction("process").objectStore("process").getAll());
    const owner = JSON.stringify(["/shop/api/slicer/", "maker"]);
    expect(rows).toEqual(
      copies.map((copy) => ({
        ...copy,
        owner,
        id: copy.name.toLowerCase(),
        base: selectionKey(selection),
      })),
    );
  } finally {
    db.close();
  }
  runtime.setSession(null);
  expect(await listed(browser())).toEqual(copies);
});

test("the exact selection, profile and installed ingress isolate copies even from another admin", async () => {
  const { save, runtime } = await editor();
  expect(await save("Mine")).toEqual(saved);
  for (const change of [{ distributionId: "other" }, { key: "different-digest" }, { slots: 2 }]) {
    expect(await personalProfiles(runtime, { ...selection, ...change }, signal)).toEqual([]);
  }
  const other = browser("other");
  other.setSession({ epoch: 2, remembered: true, access: { role: "admin", profile: "other", version: 1 } });
  for (const separate of [other, browser("maker", "/shop2"), browser("maker", "/shop", "/other/")]) {
    expect(await listed(separate)).toEqual([]);
    const second = await editor(separate);
    expect(second.model.plans.stageProcess(edit)?.()).toBe(true);
    expect(await second.save("Mine")).toEqual(saved);
    expect(await listed(separate)).toEqual([{ name: "Mine", global: { walls: 3 } }]);
    expect(await listed(runtime)).toEqual([{ name: "Mine", global: {} }]);
  }
});

test("no session, shared, missing installation, cancelled and stale editors cannot access storage", async () => {
  const { runtime, model, save } = await editor();
  const open = spyOn(IDBFactory.prototype, "open");
  try {
    const cancel = AbortSignal.abort();
    expect(await save("Cancelled", cancel)).toEqual(stale);
    expect(await personalProfiles(runtime, selection, cancel)).toEqual([]);
    const missing = new BrowserRuntime({ installed: [] });
    missing.setSession(session());
    expect(await listed(missing)).toEqual([]);
    expect(await savePersonal(browser(), model, "plate1", "Borrowed", signal)).toEqual(stale);
    for (const current of [null, { epoch: 2, access: session().access }]) {
      runtime.setSession(current);
      expect(await listed(runtime)).toEqual([]);
      expect(await save("Private")).toEqual(stale);
    }
    runtime.setSession(session());
    expect(await save("Old model")).toEqual(stale);
    expect(open).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
  }
  const fresh = await editor(runtime);
  expect(await fresh.save("Private")).toEqual(saved);
  runtime.setSession({ epoch: 3, access: session().access });
  expect(await listed(runtime)).toEqual([]);
  expect(await fresh.save("Shared")).toEqual(stale);
});

test("a masked edit or a session replacement during save aborts the copy, even after undo", async () => {
  const { runtime, model, save } = await editor();
  expect(model.plans.stageProcess({ ...edit, scope: "plate", value: 6 })?.()).toBe(true);
  const pending = save("Old");
  expect(model.plans.stageProcess(edit)?.()).toBe(true);
  expect(model.command({ type: "undo" })).toBe(true);
  expect(await pending).toEqual(stale);
  const add = IDBObjectStore.prototype.add;
  const write = spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, value, key) {
    const request = add.call(this, value, key);
    request.addEventListener("success", () => runtime.setSession({ ...session(), epoch: 2 }));
    return request;
  });
  try {
    expect(await save("Late")).toEqual(stale);
  } finally {
    write.mockRestore();
  }
  expect(await listed(runtime)).toEqual([]);
  expect(await save("Old editor")).toEqual(stale);
  expect(await (await editor(runtime)).save("Late")).toEqual(saved);
});

test("a late read after sign-out cannot expose copies to the next session", async () => {
  const { runtime, save } = await editor();
  expect(await save("Private")).toEqual(saved);
  const getAll = IDBIndex.prototype.getAll;
  const read = spyOn(IDBIndex.prototype, "getAll").mockImplementation(function (this: IDBIndex, query, count) {
    const request = getAll.call(this, query, count);
    request.addEventListener("success", () => runtime.setSession(session("other")));
    return request;
  });
  try {
    expect(await listed(runtime)).toEqual([]);
  } finally {
    read.mockRestore();
  }
  expect(await listed(runtime)).toEqual([]);
  runtime.setSession(session());
  expect(await listed(runtime)).toEqual([{ name: "Private", global: {} }]);
});

test("invalid names and missing selections refuse; simultaneous saves cannot replace another copy", async () => {
  const { save, model, runtime } = await editor();
  for (const name of ["", "  ", "a\nb", "x".repeat(101)]) {
    expect(await save(name)).toEqual({ status: "refused", reason: "name" });
  }
  expect(await savePersonal(runtime, model, "plate2", "Fine", signal)).toEqual({
    status: "refused",
    reason: "invalid",
  });
  const duplicate = { status: "refused", reason: "duplicate" } as const;
  const other = await editor();
  expect(await Promise.all([save("Café"), other.save(" CAFE\u0301 ")])).toContainEqual(duplicate);
  expect(await listed(runtime)).toHaveLength(1);
  expect(model.plans.stageProcess(edit)?.()).toBe(true);
  expect(await save("café")).toEqual(duplicate);
  expect((await listed(runtime))[0]?.global).toEqual({});
  expect(model.plans.select("plate1", { ...selection, slots: 2 })).toBe(true);
  expect(await save("Café")).toEqual(duplicate);
  expect(await save("Other")).toEqual(saved);
});

test("an invalid base or oversized Global refuses without reserving the name", async () => {
  const { save, runtime, model } = await editor();
  const { plans } = model;
  const invalid = { status: "refused", reason: "invalid" } as const;
  const badBase = { ...selection, key: "x".repeat(4097) };
  expect(plans.select("plate1", badBase)).toBe(true);
  expect(await save("Fine")).toEqual(invalid);
  expect(await personalProfiles(runtime, badBase, signal)).toEqual([]);
  expect(plans.select("plate1", selection)).toBe(true);
  const pattern = "é".repeat(32_768);
  const settings = [{ scope: "process", key: "pattern", type: "choice", choices: [pattern] }] as const;
  const oversized = { ...edit, target: { selection, settings }, key: "pattern", value: pattern };
  expect(plans.stageProcess(oversized)?.()).toBe(true);
  expect(await save("Fine")).toEqual(invalid);
  expect(await listed(runtime)).toEqual([]);
  expect(model.command({ type: "undo" })).toBe(true);
  expect(await save("Fine")).toEqual(saved);
});

test("capacity checks serialize competing tabs across selections; a different person has their own allowance", async () => {
  const { save, runtime } = await editor();
  const other = await editor();
  expect(other.model.plans.select("plate1", { ...selection, slots: 2 })).toBe(true);
  const results = await Promise.all(Array.from({ length: 63 }, (_, i) => save(`Copy ${i}`)));
  expect(results.every((row) => row.status === "saved")).toBe(true);
  const last = await Promise.all([save("Final"), other.save("Other")]);
  expect(last).toContainEqual(saved);
  expect(last).toContainEqual({ status: "refused", reason: "full" });
  expect(await listed(runtime)).toContainEqual({ name: "Copy 0", global: {} });
  expect(await (await editor(browser("other"))).save("Final")).toEqual(saved);
});

test("disabled storage and quota failure keep prior data and allow retry without a reload", async () => {
  const { save, runtime } = await editor();
  expect(await save("First")).toEqual(saved);
  const unavailable = spyOn(IDBFactory.prototype, "open").mockImplementation(() => {
    throw new DOMException("Disabled", "SecurityError");
  });
  try {
    expect(await listed(runtime)).toEqual([]);
    expect(await save("Next")).toEqual({ status: "refused", reason: "unavailable" });
  } finally {
    unavailable.mockRestore();
  }
  const quota = spyOn(IDBObjectStore.prototype, "add").mockImplementation(() => {
    throw new DOMException("Full", "QuotaExceededError");
  });
  try {
    expect(await save("Next")).toEqual({ status: "refused", reason: "full" });
  } finally {
    quota.mockRestore();
  }
  expect(await listed(runtime)).toEqual([{ name: "First", global: {} }]);
  expect(await save("Next")).toEqual(saved);
});

test("corrupt or oversized records cannot supply settings or authority, and valid neighbors survive", async () => {
  const { save, runtime } = await editor();
  expect(await save("Original")).toEqual(saved);
  const db = await result(indexedDB.open("prism3d-slicer-profiles"));
  const invalid = [
    { grant: true },
    { plate: { walls: 5 } },
    { name: " " },
    { name: "wrong-id" },
    ...[
      [],
      new Map(),
      null,
      { nested: {} },
      { walls: Number.NaN },
      { walls: Infinity },
      { "": false },
      { constructor: "unsafe" },
      { pattern: "é".repeat(32_768) },
      { pattern: "x".repeat(65_537) },
    ].map((global) => ({ global })),
  ];
  try {
    const store = db.transaction("process", "readwrite").objectStore("process");
    const owner = JSON.stringify(["/shop/api/slicer/", "maker"]);
    const base = selectionKey(selection);
    for (const [index, change] of invalid.entries()) {
      const name = `bad${index}`;
      await result(store.add({ owner, base, id: name, name, global: {}, ...change }));
    }
  } finally {
    db.close();
  }
  expect(await listed(runtime)).toEqual([{ name: "Original", global: {} }]);
  expect(await save("Next")).toEqual(saved);
  expect(await listed(runtime)).toHaveLength(2);
});
