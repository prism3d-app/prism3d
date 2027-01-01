import { afterEach, beforeEach, expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import type { EngineDescription, Setting } from "@prism3d/slicer-sdk/protocol";
import type { EngineChoices } from "../../availability/preferences";
import { testHost, textEntry, twoPlates } from "../../local/__tests__/jobs-fixture";
import { available, catalog, description } from "../../local/__tests__/metadata";
import { localJobsFor } from "../../local/jobs";
import { describeLocal } from "../../local/plate";
import type { OpenModel } from "../../open/open-model";
import type { Binding, SettingQuery } from "../intent";
import { reviewPlateSettings } from "../resolve";

const models: OpenModel[] = [];
const original = globalThis.Blob;
// The real model worker requires transferable Blobs instead of Happy DOM objects.
beforeEach(() => {
  Object.assign(globalThis, { Blob: NativeBlob });
});
afterEach(() => {
  for (const model of models.splice(0)) model.close();
  Object.assign(globalThis, { Blob: original });
});

const outer = { meaning: "line-width", role: "outer-wall" };
const site = { scope: "process" } as const;
const fixed = { mode: "explicit", unit: "mm", value: 0.42 } as const;
const width = { site, field: outer, proposed: fixed };
const native = "outer_wall_line_width";
const binding: Binding = { ...outer, scope: "process", key: native, unit: "mm", local: true };
const widthRule: Setting = { scope: "process", key: native, type: "number", unit: "mm", min: 0, max: 1 };
const walls = { site, field: { native: "walls" } };
const settings: readonly Setting[] = [
  ...description.settings,
  { scope: "machine", key: "fan", type: "boolean", default: false },
  { scope: "filament", key: "heat", type: "number", unit: "C", min: 100, max: 300 },
  { scope: "process", key: "supports", type: "boolean", default: false },
  {
    scope: "process",
    key: "style",
    type: "choice",
    choices: ["tree", "normal"],
    requires: { key: "supports", equals: true },
  },
  { scope: "process", key: "line_width", type: "number", unit: "mm", min: 0, max: 2 },
];

async function setup(rule: Setting = widthRule, fields: readonly Binding[] = [binding], local = true) {
  const model = await twoPlates();
  models.push(model);
  const engine: EngineDescription = {
    ...description,
    selection: {
      ...description.selection,
      build: {
        ...description.selection.build,
        adapterSha256: (rule.key === native ? "e" : "1").repeat(64),
      },
    },
    features: local ? ["localSettings"] : [],
    settings: [...settings, rule],
  };
  const target = await describeLocal(engine);
  if (target.status !== "ready") throw new Error(target.reason);
  const { selection } = target;
  const access = new AbortController();
  const picker = available(selection);
  const reads: string[] = [];
  const choices = testHost(model, {
    engine,
    availability: () => picker,
    lifetime: access.signal,
    timeoutMs: 5000,
    source: () => ({
      async profiles() {
        reads.push("profiles");
        return catalog;
      },
      async worker() {
        reads.push("worker");
        throw new Error("Unexpected worker");
      },
    }),
  });
  const cancel = new AbortController();
  model.plans.select("plate1", selection);
  const source = { location: "browser", choices, bindings: { selection, fields } } as const;
  const inspect = () => reviewPlateSettings(model, "plate1", source, cancel.signal);
  async function review() {
    const answer = await inspect();
    if (answer.status !== "ready" || answer.location !== "browser") throw new Error(JSON.stringify(answer));
    return answer;
  }
  return { model, target, source, access, cancel, picker, reads, inspect, review };
}

test("a reviewed absolute outer width binds to the exact declared key, not a general line width", async () => {
  for (const key of [native, "external_perimeter_extrusion_width"]) {
    const { model, target, review, reads } = await setup({ ...widthRule, key }, [{ ...binding, key }]);
    const checked = await review();
    const choice = checked.resolve(width);
    expect(choice).toMatchObject({ status: "ready", effective: null, proposed: { key, value: 0.42 } });
    if (choice.status !== "ready" || !choice.proposed) throw new Error("Missing native change");
    expect(model.plans.stageProcess({ plate: "plate1", scope: "global", target, ...choice.proposed })?.()).toBe(true);
    const changed = await review();
    expect(changed.resolve({ site, field: outer })).toMatchObject({ effective: { source: "global", value: fixed } });
    expect(changed.recipe.settingsSha256).not.toBe(checked.recipe.settingsSha256);
    expect(changed.resolve({ site, field: { native: "line_width" } })).toMatchObject({ effective: null });
    expect(reads).toEqual(["profiles", "profiles"]);
  }
});

test("a numeric declaration alone cannot authorize a semantic mapping or expand its scope", async () => {
  const { review } = await setup(widthRule, []);
  const checked = await review();
  expect(checked.resolve(width)).toMatchObject({ status: "refused", reason: "unsupported" });
  expect(checked.resolve({ site, field: { native } })).toMatchObject({ status: "ready", effective: null });
  expect(checked.resolve({ site: { scope: "machine" }, field: outer })).toMatchObject({ reason: "unsupported" });
  expect(checked.resolve({ ...width, field: { ...outer, role: "inner-wall" } })).toMatchObject({
    reason: "unsupported",
  });
  const noLocal = await setup(widthRule, [binding], false);
  expect((await noLocal.review()).resolve({ ...width, site: { scope: "local", id: "i0" } })).toMatchObject({
    reason: "scope",
  });
});

test("a percentage with no reviewed basis cannot be offered as a portable outer width", async () => {
  const { review } = await setup({ ...widthRule, unit: "%", max: 300 }, [{ ...binding, unit: "%" }]);
  const answer = (await review()).resolve({ ...width, proposed: { ...fixed, unit: "%", value: 100 } });
  expect(answer).toMatchObject({ status: "refused", reason: "unsupported" });
});

test("invalid declarations do not make a native setting portable", async () => {
  for (const entry of [
    { ...binding, unit: "cm" },
    { ...binding, automatic: -1 },
  ]) {
    const { review } = await setup(widthRule, [entry]);
    expect((await review()).resolve(width)).toMatchObject({ status: "refused", reason: "unsupported" });
  }
});

test("unlike relative bases, untyped percentages and unsupported modes never become absolute widths", async () => {
  const percent = { ...widthRule, unit: "%", max: 300, default: 110 };
  const { review } = await setup(percent, [{ ...binding, unit: "%", relativeTo: "layer-height" }]);
  const checked = await review();
  const fromNozzle = { mode: "relative", basis: "nozzle-diameter", value: 100 } as const;
  expect(checked.resolve({ ...width, proposed: fromNozzle })).toMatchObject({ reason: "mode" });
  expect(checked.resolve(width)).toMatchObject({ reason: "mode" });
  expect(checked.resolve({ ...width, proposed: { ...fixed, unit: "%", value: 100 } })).toMatchObject({
    reason: "mode",
  });
  expect(checked.resolve({ ...width, proposed: { mode: "automatic" } })).toMatchObject({ reason: "mode" });
  expect(checked.resolve({ ...width, proposed: { ...fromNozzle, basis: "layer-height" } })).toMatchObject({
    effective: { source: "profile", value: { mode: "relative", basis: "layer-height", value: 110 } },
    proposed: { key: native, value: 100 },
  });
});

test("only an explicit adapter sentinel distinguishes automatic from a numeric zero", async () => {
  const auto = await setup({ ...widthRule, default: 0 }, [{ ...binding, automatic: 0 }]);
  const checked = await auto.review();
  const zero = { ...width, proposed: { ...fixed, value: 0 } };
  expect(checked.resolve(zero)).toMatchObject({ reason: "mode" });
  expect(checked.resolve({ ...width, proposed: { mode: "automatic" } })).toMatchObject({
    effective: { source: "profile", value: { mode: "automatic" } },
    proposed: { key: native, value: 0 },
  });
  const numeric = await setup({ ...widthRule, default: 0 });
  expect((await numeric.review()).resolve(zero)).toMatchObject({
    effective: { value: { mode: "explicit", unit: "mm", value: 0 } },
    proposed: { key: native, value: 0 },
  });
});

test("the snapshot, not a caller-supplied object name, determines part, object and plate precedence", async () => {
  const { review, model, target } = await setup();
  const local = (id: string): SettingQuery => ({ site: { scope: "local", id }, field: outer });
  const edits = {
    distributionId: "one",
    machine: { fan: true },
    process: { [native]: 0.5 },
    filaments: [{ heat: 200 }],
    local: { i0: { [native]: 0.41 }, "i0.p0.f0": { [native]: 0.4 } },
  };
  model.plans.configure("plate1", target.selection, edits);
  const checked = await review();
  expect(checked.resolve(local("i0.p0.f0"))).toMatchObject({ effective: { source: "part", value: { value: 0.4 } } });
  expect(checked.resolve(local("i0"))).toMatchObject({ effective: { source: "object", value: { value: 0.41 } } });
  expect(checked.resolve(local("i1"))).toMatchObject({ reason: "scope", site: { id: "i1" } });
  expect(checked.resolve({ site, field: outer })).toMatchObject({
    effective: { source: "plate", value: { value: 0.5 } },
  });
  expect(checked.resolve({ site: { scope: "machine" }, field: { native: "fan" } })).toMatchObject({
    effective: { source: "machine", value: { value: true } },
  });
  expect(checked.resolve({ site: { scope: "filament", slot: 0 }, field: { native: "heat" } })).toMatchObject({
    effective: { source: "filament", value: { value: 200 } },
  });
  expect(checked.resolve({ site: { scope: "filament", slot: 1 }, field: { native: "heat" } })).toMatchObject({
    reason: "scope",
    site: { scope: "filament", slot: 1 },
  });
  model.plans.configure("plate1", target.selection, { ...edits, local: { i0: edits.local.i0 } });
  expect((await review()).resolve(local("i0.p0.f0"))).toMatchObject({ effective: { source: "object" } });
});

test("a dependent setting reports its controlling value, and invalid choices do not edit the document", async () => {
  const { model, target, review } = await setup();
  const checked = await review();
  const stamp = model.editStamp;
  const style = { site, field: { native: "style" } };
  expect(checked.resolve(style)).toMatchObject({ reason: "dependency", requires: { key: "supports", equals: true } });
  expect(checked.resolve({ ...width, proposed: { ...fixed, value: 3 } })).toMatchObject({ reason: "invalid" });
  expect(checked.resolve(walls)).toMatchObject({ effective: { source: "profile", value: { value: 2 } } });
  expect(model.editStamp).toBe(stamp);
  expect(model.plans.read("plate1")?.selection).toEqual(target.selection);
  model.plans.stageProcess({ plate: "plate1", target, key: "supports", scope: "global", value: true })?.();
  expect(checked.resolve(style)).toMatchObject({ reason: "stale" });
  expect((await review()).resolve(style)).toMatchObject({ status: "ready", effective: null });
});

test("inspection never selects a different build or loads a disabled engine", async () => {
  const { model, target, source, picker, reads, inspect, cancel } = await setup();
  const wrong = { ...target.selection, slots: 2 };
  const other = { ...source, bindings: { ...source.bindings, selection: wrong } };
  expect(await reviewPlateSettings(model, "plate1", other, cancel.signal)).toMatchObject({ reason: "selection" });
  expect(await reviewPlateSettings(model, "plate9", source, cancel.signal)).toMatchObject({ reason: "selection" });
  expect(await reviewPlateSettings(model, "plate2", source, cancel.signal)).toMatchObject({ reason: "selection" });
  picker.enabled.clear();
  expect(await inspect()).toMatchObject({ reason: "disabled" });
  picker.enabled.add("one");
  model.plans.select("plate1", { ...target.selection, key: "old" });
  expect(await inspect()).toMatchObject({ reason: "build" });
  expect(reads).toEqual([]);
  cancel.abort();
  expect(await inspect()).toMatchObject({ reason: "cancelled" });
});

test("a later edit or a lost grant cannot publish a stale review", async () => {
  const { model, access, target, inspect, review } = await setup();
  const pending = inspect();
  const edit = { target, key: "walls", value: 3, plate: "plate1" } as const;
  model.plans.stageProcess({ ...edit, scope: "global" })?.();
  expect(await pending).toMatchObject({ reason: "stale" });
  const global = await review();
  model.plans.stageProcess({ ...edit, scope: "plate" })?.();
  expect(global.current()).toBe(false);
  const current = await review();
  access.abort();
  expect(current.resolve(width)).toMatchObject({ reason: "stale" });
  expect(await inspect()).toMatchObject({ reason: "access-lost" });
});

test("retired metadata and a failed availability read refuse without losing the selection", async () => {
  const { model, target, source, cancel, review } = await setup();
  const inspect = (choices: EngineChoices) =>
    reviewPlateSettings(model, "plate1", { ...source, choices }, cancel.signal);
  expect(await inspect({ status: "loading" })).toMatchObject({ reason: "unavailable" });
  if (source.choices.status !== "ready") throw new Error("Missing fixture host");
  const unavailable = await inspect({
    ...source.choices,
    availability() {
      throw new Error("Unavailable host");
    },
  });
  expect(unavailable).toMatchObject({ status: "refused", reason: "unavailable" });
  expect(model.plans.read("plate1")?.selection).toEqual(target.selection);
  expect((await review()).resolve(width)).toMatchObject({ status: "ready" });
});

test("an invalid saved override exposes the path from SDK validation and can be corrected", async () => {
  const { model, target, inspect, review } = await setup();
  const edits = { distributionId: "one", machine: {}, process: { walls: 50 }, local: {}, filaments: [{}] };
  model.plans.configure("plate1", target.selection, edits);
  expect(await inspect()).toMatchObject({ status: "refused", reason: "settings", at: "process.walls" });
  model.plans.configure("plate1", target.selection, { ...edits, process: { walls: 4 } });
  expect((await review()).resolve(walls)).toMatchObject({ effective: { source: "plate", value: { value: 4 } } });
});

test("reviewing the active plate leaves completed slices usable", async () => {
  const { model } = await setup();
  const { entry, options } = await textEntry();
  const choices = testHost(model, options);
  model.plans.select("plate1", entry.selection);
  const jobs = localJobsFor(model);
  await jobs.start("plate1", choices);
  const result = jobs.completed("plate1");
  if (!result) throw new Error(JSON.stringify(jobs.state("plate1")));
  const answer = await reviewPlateSettings(
    model,
    "plate1",
    { location: "browser", choices },
    new AbortController().signal,
  );
  if (answer.status !== "ready" || answer.location !== "browser") throw new Error(JSON.stringify(answer));
  expect(answer.recipe).toEqual(result.result.recipe);
  expect(jobs.completed("plate1")).toBe(result);
});
