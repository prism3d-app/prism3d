import { afterEach, beforeEach, expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import type { EngineDescription, ProfileCatalog } from "@prism3d/slicer-sdk/protocol";
import { testHost, textEntry, twoPlates } from "../../local/__tests__/jobs-fixture";
import { available, catalog, description } from "../../local/__tests__/metadata";
import { localJobsFor } from "../../local/jobs";
import { describeLocal } from "../../local/plate";
import type { EditorPlateId } from "../../open/editor-document";
import type { OpenModel } from "../../open/open-model";
import type { ReviewedBindings } from "../intent";
import { reviewProcess } from "../process";
import { reviewPlateSettings } from "../resolve";

const models: OpenModel[] = [];
const original = globalThis.Blob;
// The real model worker needs transferable Blobs.
beforeEach(() => {
  Object.assign(globalThis, { Blob: NativeBlob });
});
afterEach(() => {
  for (const model of models.splice(0)) model.close();
  Object.assign(globalThis, { Blob: original });
});

const engine: EngineDescription = {
  ...description,
  features: ["localSettings"],
  settings: [
    { scope: "machine", key: "fan", type: "boolean" },
    { scope: "process", key: "walls", type: "number", min: 1, max: 8, unit: "count" },
    { scope: "process", key: "supports", type: "boolean", default: false },
    {
      scope: "process",
      key: "style",
      type: "choice",
      choices: ["normal", "tree"],
      requires: { key: "supports", equals: true },
    },
  ],
};
const site = { scope: "process" } as const;
const walls = { site, field: { native: "walls" } };
const style = { site, field: { native: "style" } };
const changed = { status: "changed" } as const;
const stale = { status: "refused", reason: "stale" } as const;
const conflict = { status: "refused", reason: "settings" } as const;
const empty = { distributionId: "one", machine: {}, process: {}, filaments: [{}], local: {} };

async function setup() {
  const model = await twoPlates();
  models.push(model);
  const target = await describeLocal(engine);
  if (target.status !== "ready") throw new Error(target.reason);
  const { selection } = target;
  const picker = available(selection);
  const access = new AbortController();
  const cancel = new AbortController();
  const reads: string[] = [];
  const host = {
    engine,
    lifetime: access.signal,
    availability: () => picker,
    timeoutMs: 5000,
    profiles: async (): Promise<ProfileCatalog> => catalog,
    source: () => ({
      async profiles() {
        reads.push("profiles");
        return host.profiles();
      },
      async worker() {
        reads.push("worker");
        throw new Error("Unexpected worker");
      },
    }),
  };
  const choices = testHost(model, host);
  model.plans.select("plate1", selection);
  model.plans.select("plate2", selection);
  const inspect = (plate: EditorPlateId = "plate1", bindings?: ReviewedBindings) =>
    reviewProcess(model, plate, choices, cancel.signal, bindings);
  async function review(plate?: EditorPlateId, bindings?: ReviewedBindings) {
    const result = await inspect(plate, bindings);
    if (result.status !== "ready") throw new Error(result.reason);
    return result;
  }
  function pause() {
    const start = Promise.withResolvers<void>();
    const done = Promise.withResolvers<ProfileCatalog>();
    host.profiles = () => {
      start.resolve();
      return done.promise;
    };
    return { started: start.promise, resume: () => done.resolve(catalog) };
  }
  return { model, host, picker, access, cancel, target, choices, reads, inspect, review, pause };
}

test("2 profile → 3 Global → 5 plate resolves both scopes independently and each reset is one undo step", async () => {
  const { model, review, choices } = await setup();
  const initial = await review();
  expect(initial.fields.map(({ rule }) => rule.key)).toEqual(["walls", "supports", "style"]);
  expect(initial.global.resolve(walls)).toMatchObject({ effective: { source: "profile", value: { value: 2 } } });
  expect(initial.plate.resolve({ site: { scope: "machine" }, field: { native: "fan" } })).toMatchObject({
    reason: "scope",
  });
  expect(await initial.change("global", "walls", 3)).toEqual(changed);
  expect(initial.current()).toBe(false);
  expect(initial.global.resolve(walls)).toMatchObject(stale);
  expect(await initial.change("plate", "walls", 6)).toEqual(stale);
  const inherited = await review();
  expect(inherited.plate.resolve(walls)).toMatchObject({ effective: { source: "global", value: { value: 3 } } });
  expect(await inherited.change("plate", "walls", 5)).toEqual(changed);
  const pinned = await review();
  expect(pinned.global.resolve(walls)).toMatchObject({ effective: { source: "global", value: { value: 3 } } });
  expect(pinned.plate.resolve(walls)).toMatchObject({ effective: { source: "plate", value: { value: 5 } } });
  expect((await review("plate2")).plate.resolve(walls)).toMatchObject({ effective: { source: "global" } });
  const recipe = () => reviewPlateSettings(model, "plate1", { location: "browser", choices }, model.signal);
  const before = await recipe();
  if (before.status !== "ready" || before.location !== "browser") throw new Error("No browser recipe");
  expect(await pinned.change("global", "walls", null)).toEqual(changed);
  expect(pinned.current()).toBe(false);
  const reset = await review();
  expect(reset.global.resolve(walls)).toMatchObject({ effective: { source: "profile", value: { value: 2 } } });
  expect(await recipe()).toMatchObject({ recipe: before.recipe });
  expect(await reset.change("plate", "walls", null)).toEqual(changed);
  expect((await review()).plate.resolve(walls)).toMatchObject({
    effective: { source: "profile", value: { value: 2 } },
  });
  expect(await recipe()).not.toMatchObject({ recipe: before.recipe });
  expect(model.command({ type: "undo" })).toBe(true);
  expect(model.plans.process("plate1")).toEqual({ global: {}, plate: { walls: 5 } });
  expect(model.command({ type: "undo" })).toBe(true);
  expect(model.plans.process("plate1")).toEqual({ global: { walls: 3 }, plate: { walls: 5 } });
  expect(model.command({ type: "redo" })).toBe(true);
  expect((await review()).global.resolve(walls)).toMatchObject({ effective: { source: "profile" } });
});

test("a plate-only dependency cannot enable Global; invalid combinations and resets preserve the draft", async () => {
  const { model, review, reads } = await setup();
  expect(await (await review()).change("plate", "supports", true)).toEqual(changed);
  const active = await review();
  expect(active.global.resolve(style)).toMatchObject({ reason: "dependency", requires: { key: "supports" } });
  expect(active.plate.resolve(style)).toMatchObject({ status: "ready", effective: null });
  expect(await active.change("global", "style", "tree")).toMatchObject({ reason: "dependency" });
  expect(await active.change("plate", "style", "tree")).toEqual(changed);
  const pinned = await review();
  const stamp = model.editStamp;
  const signal = model.plans.untilEdited("plate1");
  reads.length = 0;
  for (const value of [false, null]) {
    expect(await pinned.change("plate", "supports", value)).toMatchObject(conflict);
    expect(model.editStamp).toBe(stamp);
    expect(signal?.aborted).toBe(false);
  }
  expect(reads).toEqual(["profiles", "profiles"]);
  expect(model.plans.process("plate1")?.plate).toEqual({ supports: true, style: "tree" });
  expect(await pinned.change("plate", "style", null)).toEqual(changed);
  expect(await (await review()).change("plate", "supports", null)).toEqual(changed);
  expect(model.plans.process("plate1")?.plate).toEqual({});
});

test("a masked invalid Global namespace is refused rather than reported as the selected plate's valid value", async () => {
  const { model, target, inspect, review } = await setup();
  const { plans } = model;
  const setting = { plate: "plate1", target, key: "supports", value: true } as const;
  expect(plans.stageProcess({ ...setting, scope: "plate" })?.()).toBe(true);
  expect(plans.stageProcess({ ...setting, scope: "global", key: "style", value: "tree" })?.()).toBe(true);
  const stamp = model.editStamp;
  expect(await inspect()).toMatchObject(conflict);
  expect(model.editStamp).toBe(stamp);
  expect(model.command({ type: "undo" })).toBe(true);
  expect((await review()).global.resolve(style)).toMatchObject({ reason: "dependency" });
});

test("the SDK checks Global alone even when every plate masks the proposed controller", async () => {
  const { model, review } = await setup();
  expect(await (await review()).change("global", "supports", true)).toEqual(changed);
  expect(await (await review()).change("global", "style", "tree")).toEqual(changed);
  for (const id of ["plate1", "plate2"] as const) {
    expect(await (await review(id)).change("plate", "supports", true)).toEqual(changed);
  }
  const before = model.editStamp;
  const checked = await review();
  expect(await checked.change("global", "supports", null)).toMatchObject(conflict);
  expect(model.editStamp).toBe(before);
  expect(checked.global.resolve(style)).toMatchObject({ effective: { source: "global", value: { value: "tree" } } });
});

test("Global changes check inherited plate and local dependencies, but skip a sibling masking the key", async () => {
  const { model, target, review, reads } = await setup();
  const { plans } = model;
  expect(await (await review()).change("global", "supports", true)).toEqual(changed);
  const dependent = { style: "normal" };
  for (const edit of [{ process: dependent }, { local: { i1: dependent } }]) {
    expect(plans.configure("plate2", target.selection, { ...empty, ...edit })).toBe(true);
    const active = await review();
    const stamp = model.editStamp;
    expect(await active.change("global", "supports", false)).toMatchObject(conflict);
    expect(await active.change("global", "supports", null)).toMatchObject(conflict);
    expect(model.editStamp).toBe(stamp);
    expect(plans.process("plate2")?.global).toEqual({ supports: true });
  }
  expect(await (await review("plate2")).change("plate", "supports", true)).toEqual(changed);
  const sibling = plans.untilEdited("plate2");
  const active = await review();
  reads.length = 0;
  expect(await active.change("global", "supports", false)).toEqual(changed);
  expect(reads).toEqual(["profiles"]);
  expect(sibling?.aborted).toBe(false);
  expect(plans.process("plate2")).toEqual({ global: { supports: false }, plate: { supports: true } });
});

test("Global validation also checks an unmasked anchor's explicit dependencies", async () => {
  const { model, review } = await setup();
  expect(await (await review()).change("global", "supports", true)).toEqual(changed);
  expect(await (await review()).change("plate", "style", "normal")).toEqual(changed);
  const active = await review();
  expect(await active.change("global", "supports", null)).toMatchObject(conflict);
  expect(await active.change("global", "walls", 3)).toEqual(changed);
  expect(model.plans.process("plate1")).toEqual({ global: { supports: true, walls: 3 }, plate: { style: "normal" } });
});

test("only exact reviewed bindings and declared process values are editable; no-ops preserve redo", async () => {
  const { model, target, inspect, review, reads } = await setup();
  const field = { meaning: "walls", role: "count" };
  const fields = [{ ...field, ...site, key: "walls", unit: "count" }];
  const { selection } = target;
  expect(await inspect("plate1", { fields, selection: { ...selection, slots: 2 } })).toMatchObject({
    reason: "selection",
  });
  expect(await (await review()).change("global", "walls", 3)).toEqual(changed);
  model.command({ type: "undo" });
  const active = await review("plate1", { fields, selection });
  expect(active.global.resolve({ site, field })).toMatchObject({ effective: { value: { value: 2 } } });
  const stamp = model.editStamp;
  reads.length = 0;
  for (const value of ["3", Number.NaN, 0, 9, null]) {
    expect(await active.change("global", "walls", value)).toMatchObject({ reason: "invalid" });
  }
  expect(await active.change("plate", "fan", true)).toMatchObject({ reason: "unsupported" });
  expect(await active.change("plate", "supports", true)).toMatchObject({ reason: "unsupported" });
  expect(await active.change("global", "unknown", null)).toMatchObject({ reason: "unsupported" });
  expect(model.editStamp).toBe(stamp);
  expect(reads).toEqual([]);
  expect(model.history.redo).toBe(true);
});

test("each proposal checks fresh pins and catalog before committing, and recovery needs no speculative undo", async () => {
  const { model, host, review, pause, reads } = await setup();
  const active = await review();
  const stamp = model.editStamp;
  host.engine = { ...engine, selection: { ...engine.selection, format: "other" } };
  expect(await active.change("plate", "walls", 3)).toMatchObject({ reason: "build" });
  host.engine = engine;
  host.profiles = async () => ({ ...catalog, distributionId: "wrong" });
  expect(await active.change("plate", "walls", 3)).toMatchObject({ reason: "invalid-profile" });
  const gate = pause();
  const pending = active.change("plate", "walls", 3);
  await gate.started;
  expect(model.editStamp).toBe(stamp);
  expect(model.plans.process("plate1")).toEqual({ global: {}, plate: {} });
  gate.resume();
  expect(await pending).toEqual(changed);
  expect(reads).toEqual(["profiles", "profiles", "profiles"]);
  expect(model.plans.process("plate1")?.plate).toEqual({ walls: 3 });
  model.command({ type: "undo" });
  expect(model.plans.process("plate1")?.plate).toEqual({});
});

test("a source-only pin and undo while validation waits still supersede both the review and proposal", async () => {
  const { model, target, review, pause } = await setup();
  expect(await (await review()).change("global", "walls", 3)).toEqual(changed);
  const active = await review();
  const signal = model.plans.untilEdited("plate1");
  const gate = pause();
  const pending = active.change("plate", "walls", 5);
  await gate.started;
  const pin = model.plans.stageProcess({ plate: "plate1", scope: "plate", key: "walls", value: 3, target });
  expect(pin?.()).toBe(true);
  expect(model.command({ type: "undo" })).toBe(true);
  gate.resume();
  expect(await pending).toEqual(stale);
  expect(signal?.aborted).toBe(false);
  expect(active.plate.resolve(walls)).toMatchObject(stale);
  expect(model.history.redo).toBe(true);
  expect(model.plans.process("plate1")?.plate).toEqual({});
});

test("a masked change during review cannot publish outdated Global settings", async () => {
  const { model, target, review, inspect, pause } = await setup();
  expect(await (await review()).change("plate", "walls", 5)).toEqual(changed);
  const gate = pause();
  const pending = inspect();
  await gate.started;
  const change = model.plans.stageProcess({ plate: "plate1", scope: "global", key: "walls", value: 4, target });
  expect(change?.()).toBe(true);
  gate.resume();
  expect(await pending).toEqual(stale);
  expect((await review()).global.resolve(walls)).toMatchObject({
    effective: { source: "global", value: { value: 4 } },
  });
});

test("cancellation, policy and grant loss while checking the proposed value cannot commit", async () => {
  for (const reason of ["cancelled", "disabled", "access-lost"] as const) {
    const { model, review, cancel, picker, access, pause } = await setup();
    const active = await review();
    const stamp = model.editStamp;
    const gate = pause();
    const pending = active.change("global", "walls", 5);
    await gate.started;
    if (reason === "cancelled") cancel.abort();
    if (reason === "disabled") picker.enabled.clear();
    if (reason === "access-lost") access.abort();
    gate.resume();
    expect(await pending).toMatchObject({ status: "refused", reason });
    expect(active.current()).toBe(false);
    expect(model.editStamp).toBe(stamp);
    expect(model.plans.process("plate1")?.global).toEqual({});
  }
});

test("inspection, failed edits, equal pins and masked edits preserve completed SDK files", async () => {
  const model = await twoPlates();
  models.push(model);
  const { entry, options } = await textEntry();
  const choices = testHost(model, options);
  const { plans } = model;
  const jobs = localJobsFor(model);
  const inspect = async () => {
    const result = await reviewProcess(model, "plate1", choices, model.signal);
    if (result.status !== "ready") throw new Error(result.reason);
    return result;
  };
  for (const id of ["plate1", "plate2"] as const) plans.select(id, entry.selection);
  expect(await (await inspect()).change("global", "walls", 3)).toEqual(changed);
  await jobs.start("plate1", choices);
  await jobs.start("plate2", choices);
  const one = jobs.completed("plate1");
  const two = jobs.completed("plate2");
  if (!one || !two) throw new Error("Missing SDK results");
  const inherited = await inspect();
  expect(await inherited.change("plate", "walls", 9)).toMatchObject({ reason: "invalid" });
  expect(await inherited.change("plate", "walls", 3)).toEqual(changed);
  expect(inherited.current()).toBe(false);
  expect(jobs.completed("plate1")).toBe(one);
  expect(jobs.completed("plate2")).toBe(two);
  expect(await (await inspect()).change("global", "walls", 4)).toEqual(changed);
  expect(jobs.completed("plate1")).toBe(one);
  expect(jobs.completed("plate2")).toBeUndefined();
  expect(await (await inspect()).change("plate", "walls", null)).toEqual(changed);
  expect(jobs.completed("plate1")).toBeUndefined();
});
