import { afterEach, expect, test } from "bun:test";
import type { OpenModel } from "../../open/open-model";
import { localJobsFor } from "../jobs";
import { describeLocal, type LocalJob } from "../plate";
import { LocalPreview } from "../preview";
import { registry, restoreRegistry } from "./bun-registry";
import { testHost, textEntry, twoPlates } from "./jobs-fixture";
import { available, catalog, description } from "./metadata";
import { fixture } from "./signed";

const models: OpenModel[] = [];
afterEach(() => {
  for (const model of models.splice(0)) model.close();
  restoreRegistry();
});

async function setup() {
  const item = fixture(description, "one", 25);
  const { channel, reads } = registry([item]);
  const model = await twoPlates();
  models.push(model);
  const entry = await describeLocal(item.engine);
  if (entry.status !== "ready") throw new Error(entry.reason);
  const session = new AbortController();
  const lifetime = session.signal;
  const options = {
    engine: item.engine,
    availability: () => available(entry.selection),
    lifetime,
    timeoutMs: 5000,
    source: () => ({
      profiles: async () => catalog,
      worker: async () => channel(item, item.pin, lifetime, item.pin),
    }),
  };
  model.plans.select("plate1", entry.selection);
  model.plans.select("plate2", entry.selection);
  const choices = testHost(model, options);
  return { model, jobs: localJobsFor(model), entry, options, reads, session, choices };
}

test("one model retains the original completed slice across detach and reattach, not across sessions", async () => {
  const { model, jobs } = await setup();
  const { entry, options, access } = await textEntry();
  model.plans.select("plate1", entry.selection);
  const changes: string[] = [];
  const detach = jobs.subscribe(() => changes.push(jobs.state("plate1").status));
  const pending = jobs.start("plate1", testHost(model, options));
  detach();
  await pending;
  expect(changes).toEqual(["running"]);
  const attached = localJobsFor(model);
  const slice = attached.completed("plate1");
  if (!slice) throw new Error(JSON.stringify(attached.state("plate1")));
  expect(jobs.completed("plate1")).toBe(slice);
  const preview = new LocalPreview(model.plans, () => {});
  await preview.open("plate1", slice);
  const result = preview.result("plate1");
  if (result?.status !== "toolpath") throw new Error(result?.status);
  expect(result.path.lines[0]?.points).toEqual(new Float32Array([1, 2, 3, 10, 2, 3]));
  const other = await twoPlates();
  models.push(other);
  expect(localJobsFor(other).completed("plate1")).toBeUndefined();
  access.abort();
  expect(attached.completed("plate1")).toBeUndefined();
  expect(attached.state("plate1")).toEqual({ status: "idle" });
  expect(preview.result("plate1")).toBeUndefined();
});

test("only one explicit start runs per model; cancellation on signed worker progress preserves siblings", async () => {
  const { jobs, choices, reads } = await setup();
  const first = jobs.start("plate1", choices);
  expect(jobs.busy).toBe(true);
  await jobs.start("plate2", choices);
  expect(jobs.state("plate2")).toEqual({ status: "idle" });
  await first;
  const result = jobs.completed("plate1");
  if (!result) throw new Error(JSON.stringify(jobs.state("plate1")));
  const progress: number[] = [];
  const unsubscribe = jobs.subscribe(() => {
    const state = jobs.state("plate2");
    if (state.status !== "running" || state.percent === null) return;
    progress.push(state.percent);
    jobs.cancel();
  });
  await jobs.start("plate2", choices);
  unsubscribe();
  expect(progress).toEqual([25]);
  expect(jobs.busy).toBe(false);
  expect(jobs.state("plate2")).toEqual({ status: "refused", reason: "cancelled" });
  expect(jobs.completed("plate2")).toBeUndefined();
  expect(reads).toHaveLength(2);
  await jobs.start("plate2", choices);
  const second = jobs.completed("plate2");
  if (!second) throw new Error(JSON.stringify(jobs.state("plate2")));
  expect(new Float32Array(await second.file.arrayBuffer())).toEqual(new Float32Array([1, 2, 3, 20, 2, 3, 1, 8, 3]));
  expect(jobs.completed("plate1")).toBe(result);
});

test("a disabled or mismatched choice cannot load or reselect an engine; recovery requires a fresh start", async () => {
  const { model, jobs, entry, options, reads } = await setup();
  const picker = available(entry.selection);
  picker.enabled.clear();
  const current = testHost(model, { ...options, availability: () => picker });
  await jobs.start("plate1", current);
  expect(jobs.state("plate1")).toMatchObject({ status: "refused", reason: "disabled", action: "settings" });
  picker.enabled.add("one");
  expect(jobs.completed("plate1")).toBeUndefined();
  model.plans.select("plate1", { ...entry.selection, key: "different-build" });
  expect(jobs.state("plate1")).toEqual({ status: "idle" });
  await jobs.start("plate1", current);
  expect(jobs.state("plate1")).toMatchObject({ status: "refused", reason: "build", action: "settings" });
  expect(model.plans.read("plate1")?.selection?.key).toBe("different-build");
  expect(reads).toEqual([]);
  model.plans.select("plate1", entry.selection);
  await jobs.start("plate1", current);
  expect(jobs.state("plate1")).toEqual({ status: "complete" });
});

test("a new preparation invalidates only its plate, even without an edit", async () => {
  const { model, jobs, entry, options, session, choices } = await setup();
  await jobs.start("plate1", choices);
  await jobs.start("plate2", choices);
  const events: string[] = [];
  const detach = jobs.subscribe(() => events.push(jobs.state("plate1").status));
  await entry.slice(model.plans, "plate1", { ...options, cancel: new AbortController().signal });
  expect(events).toEqual(["idle"]);
  detach();
  expect(jobs.completed("plate1")).toBeUndefined();
  expect(jobs.state("plate2")).toEqual({ status: "complete" });
  session.abort();
  expect(jobs.state("plate2")).toEqual({ status: "idle" });
});

test("edits release a pending start immediately and its late reply cannot overwrite the next result", async () => {
  const { model, jobs, choices } = await setup();
  const pending = jobs.start("plate1", choices);
  model.plans.edit("plate1", { materials: [0], layerHeights: [] });
  expect(jobs.busy).toBe(false);
  expect(jobs.state("plate1")).toEqual({ status: "idle" });
  const retry = jobs.start("plate1", choices);
  await pending;
  expect(jobs.state("plate1")).toEqual({ status: "running", percent: null });
  await retry;
  expect(jobs.state("plate1")).toEqual({ status: "complete" });
  model.plans.edit("plate1", { materials: [0], layerHeights: [] });
  expect(jobs.completed("plate1")).toBeUndefined();
});

test("closing a model clears both a refusal and an in-flight start and prevents restart", async () => {
  const { model, jobs, choices, reads } = await setup();
  choices.runtime.setSession(null);
  await jobs.start("plate1", choices);
  expect(jobs.state("plate1")).toEqual({ status: "refused", reason: "access-lost" });
  choices.runtime.setSession({ epoch: 2, access: { role: "admin", profile: "fixture", version: 1 } });
  const pending = jobs.start("plate2", choices);
  model.close();
  expect(jobs.busy).toBe(false);
  expect(jobs.state("plate1")).toEqual({ status: "idle" });
  await pending;
  await jobs.start("plate2", choices);
  expect(jobs.state("plate2")).toEqual({ status: "idle" });
  expect(reads).toEqual([]);
});

test("losing access while resolving profiles suppresses any late completion", async () => {
  const { model, jobs, options, session, reads } = await setup();
  const loading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const source: LocalJob["source"] = () => ({
    ...options.source(),
    async profiles() {
      loading.resolve();
      await release.promise;
      return catalog;
    },
  });
  const pending = jobs.start("plate1", testHost(model, { ...options, source }));
  await loading.promise;
  session.abort();
  expect(jobs.busy).toBe(false);
  release.resolve();
  await pending;
  expect(jobs.state("plate1")).toEqual({ status: "idle" });
  expect(reads).toEqual([]);
});

test("a rejected availability lookup drops the old result and cannot strand the model busy", async () => {
  const { jobs, choices } = await setup();
  await jobs.start("plate1", choices);
  const previous = jobs.completed("plate1");
  await jobs.start("plate1", {
    ...choices,
    availability() {
      throw new Error("Host unavailable");
    },
  });
  expect(previous?.current()).toBe(false);
  expect(jobs.completed("plate1")).toBeUndefined();
  expect(jobs.state("plate1")).toEqual({ status: "refused", reason: "unavailable" });
  expect(jobs.busy).toBe(false);
  await jobs.start("plate1", choices);
  expect(jobs.state("plate1")).toEqual({ status: "complete" });
});
