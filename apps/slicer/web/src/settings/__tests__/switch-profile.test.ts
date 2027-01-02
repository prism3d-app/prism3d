import { expect, test } from "bun:test";
import { reviewProcess } from "../process";
import { switchProfile } from "../switch-profile";
import { profileFixtures, setup } from "./profile-fixture";

profileFixtures();

const changed = { status: "changed" } as const;
const refused = (reason: string) => ({ status: "refused", reason }) as const;
const exceptions = {
  distributionId: "one",
  process: { walls: 4 },
  local: { i0: { walls: 2 }, "i0.p0.f0": { walls: 1 } },
  machine: { fan: true },
  filaments: [{ heat: 217 }],
};
const edits = { materials: [1], layerHeights: [{ z: 0, height: 0.2 }] };

async function edited() {
  const host = await setup();
  const { plans, standard, apply } = host;
  expect(plans.edit("plate1", edits)).toBe(true);
  expect(await apply({ mode: "profile", selection: standard.selection, global: { walls: 3 } })).toEqual(changed);
  expect(plans.configure("plate1", standard.selection, exceptions)).toBe(true);
  return host;
}

test("a process digest change carries explicit exceptions and keep carries only sparse Global, in one undo", async () => {
  const { model, plans, standard, fine, apply } = await edited();
  plans.select("plate2", standard.selection);
  const second = plans.read("plate2");
  const first = plans.untilEdited("plate1");
  const sibling = plans.untilEdited("plate2");
  const before = plans.read("plate1");
  const gate = fine.pause();
  const pending = apply({ selection: fine.selection, mode: "keep" });
  await gate.started;
  expect(plans.read("plate1")).toEqual(before);
  expect(first?.aborted).toBe(false);
  gate.resume();
  expect(await pending).toEqual(changed);
  expect(first?.aborted).toBe(true);
  expect(plans.read("plate1")).toMatchObject({ selection: fine.selection, overrides: exceptions, edits });
  expect(plans.process("plate1")).toEqual({ global: { walls: 3 }, plate: { walls: 4 } });
  expect(model.command({ type: "undo" })).toBe(true);
  expect(plans.read("plate1")).toMatchObject({ selection: standard.selection, overrides: exceptions, edits });
  expect(model.command({ type: "redo" })).toBe(true);
  expect(plans.read("plate1")?.selection).toEqual(fine.selection);
  expect(await apply({ mode: "keep", selection: standard.selection })).toEqual(changed);
  expect(plans.read("plate1")?.overrides).toEqual(exceptions);
  expect(plans.read("plate2")).toEqual(second);
  expect(sibling?.aborted).toBe(false);
});

test("profile values use the new preset; a personal profile changes only Global even on the same pin", async () => {
  const { model, plans, choices, fine, apply } = await edited();
  expect(await apply({ selection: fine.selection, mode: "profile" })).toEqual(changed);
  expect(plans.process("plate1")).toEqual({ global: {}, plate: { walls: 4 } });
  const review = await reviewProcess(model, "plate1", choices, model.signal);
  if (review.status !== "ready") throw new Error(review.reason);
  expect(review.global.resolve({ site: { scope: "process" }, field: { native: "walls" } })).toMatchObject({
    effective: { source: "profile", value: { value: 1 } },
  });
  const signal = plans.untilEdited("plate1");
  const global = { walls: 2 };
  const pending = apply({ selection: fine.selection, mode: "profile", global });
  global.walls = 8;
  expect(await pending).toEqual(changed);
  expect(plans.process("plate1")).toEqual({ global: { walls: 2 }, plate: { walls: 4 } });
  expect(plans.read("plate1")?.overrides).toEqual(exceptions);
  expect(signal?.aborted).toBe(false);
  expect(model.command({ type: "undo" })).toBe(true);
  expect(plans.process("plate1")?.global).toEqual({});
  expect(await apply({ mode: "restore", selection: fine.selection })).toEqual(refused("unchanged"));
  expect(model.history.redo).toBe(true);
});

test("inactive native overrides and Global survive other distributions, changed adapter digests and 3MF", async () => {
  const { model, plans, apply, standard, updated, other } = await edited();
  for (const { selection } of [updated, other]) {
    expect(await apply({ mode: "keep", selection })).toEqual(refused("incompatible"));
    expect(plans.read("plate1")?.selection).toEqual(standard.selection);
    expect(await apply({ mode: "restore", selection })).toEqual(changed);
    expect(plans.process("plate1")).toEqual({ global: {}, plate: {} });
    expect(plans.read("plate1")?.overrides).toEqual({
      distributionId: selection.distributionId,
      process: {},
      local: {},
      machine: {},
      filaments: [{}],
    });
    const override = { ...exceptions, distributionId: selection.distributionId, process: { walls: 1 } };
    expect(plans.configure("plate1", selection, override)).toBe(true);
    expect(await apply({ mode: "profile", selection: standard.selection })).toEqual(changed);
    expect(plans.process("plate1")?.global).toEqual({ walls: 3 });
  }
  const saved = await model.writeEditable();
  if (saved.status !== "ready") throw new Error(saved.status);
  const reopened = await setup(saved.file);
  expect(reopened.plans.read("plate1")).toMatchObject({ selection: standard.selection, edits, overrides: exceptions });
  expect(reopened.plans.process("plate1")?.global).toEqual({ walls: 3 });
  for (const { selection } of [other, updated]) {
    expect(await reopened.apply({ mode: "restore", selection })).toEqual(changed);
    expect(reopened.plans.process("plate1")).toEqual({ global: {}, plate: { walls: 1 } });
  }
});

test("a destination in use by another plate cannot have Global replaced behind its back", async () => {
  const { model, plans, apply, fine } = await edited();
  plans.select("plate2", fine.selection);
  plans.stageProcess({ scope: "global", plate: "plate2", target: fine, key: "walls", value: 2 })?.();
  const stamp = model.editStamp;
  for (const mode of ["keep", "profile"] as const) {
    expect(await apply({ mode, selection: fine.selection })).toEqual(refused("shared-global"));
    expect(model.editStamp).toBe(stamp);
  }
  expect(await apply({ mode: "profile", selection: fine.selection, global: { walls: 2 } })).toEqual(changed);
  expect(plans.process("plate2")).toEqual({ global: { walls: 2 }, plate: {} });
});

test("a carry refuses to overwrite a saved local exception; an explicit restore can recover it", async () => {
  const { plans, apply, standard, fine } = await edited();
  const previous = { ...exceptions, local: { i0: { walls: 4 } } };
  plans.select("plate1", fine.selection);
  plans.configure("plate1", fine.selection, previous);
  plans.select("plate1", standard.selection);
  expect(await apply({ mode: "profile", selection: fine.selection })).toEqual(refused("conflict"));
  expect(plans.read("plate1")?.overrides).toEqual(exceptions);
  expect(await apply({ mode: "restore", selection: fine.selection })).toEqual(changed);
  expect(plans.read("plate1")?.overrides).toEqual(previous);
});

test("first multi-slot selection requires a real route and keeps layer edits without permitting a later reroute", async () => {
  const { model, plans, apply, multi } = await setup();
  const request = { mode: "restore", selection: multi.selection } as const;
  plans.edit("plate1", { ...edits, materials: [0] });
  const stamp = model.editStamp;
  expect(await apply(request)).toEqual(refused("material"));
  expect(await apply({ ...request, materials: [2, 0] })).toEqual(refused("material"));
  expect(model.editStamp).toBe(stamp);
  expect(await apply({ ...request, materials: [1, 0] })).toEqual(changed);
  expect(await apply({ ...request, materials: [0, 1] })).toEqual(refused("material"));
  expect(plans.read("plate1")?.edits).toEqual({ ...edits, materials: [1, 0] });
  expect(model.command({ type: "undo" })).toBe(true);
  expect(plans.read("plate1")).toMatchObject({ selection: null, edits: { ...edits, materials: [0] } });
  plans.edit("plate1", edits);
  expect(await apply({ ...request, materials: [0, 1] })).toEqual(refused("material"));
  expect(await apply({ ...request, materials: [1, 0] })).toEqual(changed);
  expect(plans.read("plate1")?.edits).toEqual({ ...edits, materials: [1, 0] });
});

test("the SDK refuses masked invalid Global values, dependent locals and mismatched native units", async () => {
  const { model, plans, apply, standard, fine } = await edited();
  const request = { mode: "profile", selection: fine.selection } as const;
  const stamp = model.editStamp;
  for (const global of [{ walls: 5 }, { walls: Number.NaN }, { fan: true }, { style: "tree" }]) {
    expect(await apply({ ...request, global })).toEqual(refused("settings"));
    expect(model.editStamp).toBe(stamp);
  }
  const rules = fine.engine.settings;
  fine.engine = {
    ...fine.engine,
    settings: rules.map((rule) => (rule.type === "number" ? { ...rule, unit: "mm" } : rule)),
  };
  expect(await apply(request)).toEqual(refused("incompatible"));
  fine.engine = { ...fine.engine, settings: rules };
  plans.configure("plate1", standard.selection, { ...exceptions, local: { i0: { style: "tree" } } });
  expect(await apply(request)).toEqual(refused("settings"));
  expect(plans.read("plate1")?.selection).toEqual(standard.selection);
  expect(await apply({ ...request, global: { supports: true } })).toEqual(changed);
});

test("only an approved exact grant on the held model may select; never fall back to another valid pin", async () => {
  const { model, choices, apply, grants, fine, standard, cancel } = await setup();
  const request = { mode: "restore", selection: fine.selection } as const;
  const stamp = model.editStamp;
  expect(await switchProfile(model, "plate9", choices, request, cancel.signal)).toEqual(refused("selection"));
  expect(await switchProfile(model, "plate1", { status: "loading" }, request, cancel.signal)).toEqual(
    refused("unavailable"),
  );
  expect(await apply({ ...request, global: { walls: 2 } })).toEqual(refused("settings"));
  expect(await apply({ ...request, selection: { ...fine.selection, key: "missing" } })).toEqual(refused("build"));
  grants.delete(fine.selection.key);
  expect(await apply(request)).toEqual(refused("unavailable"));
  grants.set(fine.selection.key, standard);
  expect(await apply(request)).toEqual(refused("selection"));
  const foreign = await setup();
  expect(await switchProfile(model, "plate1", foreign.choices, request, cancel.signal)).toEqual(refused("access-lost"));
  cancel.abort();
  expect(await apply(request)).toEqual(refused("cancelled"));
  expect(model.editStamp).toBe(stamp);
  expect(model.history.undo).toBe(false);
});

test("revocation, cancellation or a stale host during SDK validation never publishes a speculative edit", async () => {
  for (const reason of ["cancelled", "disabled", "access-lost", "session", "stale"]) {
    const { model, apply, plans, fine, cancel, runtime, picker, grants } = await edited();
    const stamp = model.editStamp;
    const before = plans.read("plate1");
    const gate = fine.pause();
    const pending = apply({ mode: "profile", selection: fine.selection });
    await gate.started;
    if (reason === "cancelled") cancel.abort();
    if (reason === "disabled") picker.enabled.clear();
    if (reason === "access-lost") fine.access.abort();
    if (reason === "session") runtime.setSession(null);
    if (reason === "stale") grants.delete(fine.selection.key);
    gate.resume();
    expect(await pending).toEqual(refused(reason === "session" ? "access-lost" : reason));
    expect(model.editStamp).toBe(stamp);
    expect(plans.read("plate1")).toEqual(before);
  }
});

test("an intervening edit followed by undo still invalidates the staged switch and preserves redo", async () => {
  const { model, apply, plans, fine } = await edited();
  const gate = fine.pause();
  const pending = apply({ mode: "keep", selection: fine.selection });
  await gate.started;
  model.command({ type: "rename-plate", plate: "plate1", name: "Changed" });
  model.command({ type: "undo" });
  gate.resume();
  expect(await pending).toEqual(refused("stale"));
  expect(model.history.redo).toBe(true);
  expect(plans.read("plate1")?.overrides).toEqual(exceptions);
});

test("a carry requires live source authority and an exact destination catalog, not just declared keys", async () => {
  const { model, apply, standard, fine, plans } = await edited();
  const request = { mode: "keep", selection: fine.selection } as const;
  const stamp = model.editStamp;
  fine.profiles = standard.profiles;
  expect(await apply(request)).toEqual(refused("invalid-profile"));
  const gate = fine.pause();
  const pending = apply(request);
  await gate.started;
  standard.access.abort();
  gate.resume();
  expect(await pending).toEqual(refused("stale"));
  expect(await apply(request)).toEqual(refused("access-lost"));
  expect(model.editStamp).toBe(stamp);
  expect(await apply({ ...request, mode: "restore" })).toEqual(changed);
  expect(plans.process("plate1")).toEqual({ global: {}, plate: {} });
});
