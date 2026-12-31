import { afterEach, beforeEach, expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { BrowserRuntime, type BrowserSelection, type BrowserSliceGrant } from "@prism3d/shared/runtime";
import { type EngineChoices, watchBrowserEngines } from "../../availability/preferences";
import { localJobsFor } from "../jobs";
import { describeLocal } from "../plate";
import { textEntry, twoPlates } from "./jobs-fixture";
import { available } from "./metadata";

const profile = "ab123456-1234-4567-8901-123456789abc";
const cleanup: (() => void)[] = [];
// Bun's model worker needs a transferable Blob, not Happy DOM's page implementation.
const { Blob: original } = globalThis;
beforeEach(() => Object.assign(globalThis, { Blob: NativeBlob }));
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  Object.assign(globalThis, { Blob: original });
});

async function setup() {
  const model = await twoPlates();
  const { entry, options, access } = await textEntry();
  const { distributions } = available(entry.selection);
  const resolutions: BrowserSelection[] = [];
  let grant: BrowserSliceGrant | undefined = options;
  const runtime = new BrowserRuntime({
    installed: [{ id: "slicer", apiBase: "/api/slicer/" }],
    fetch: async () =>
      Response.json({ profile_scope: profile, revision: "ef123456-1234-4567-8901-123456789abc", enabled: ["one"] }),
    browserEngines: () => distributions,
    browserSlice(session, selection) {
      expect(session.access.profile).toBe(profile);
      resolutions.push(selection);
      return grant;
    },
  });
  runtime.setSession({ epoch: 1, access: { role: "user", profile, version: 1, printer_ids: [] } });
  runtime.openWork.hold(model);
  const ready = Promise.withResolvers<EngineChoices>();
  const watch = watchBrowserEngines(runtime, (value) => {
    if (value.status !== "loading") ready.resolve(value);
  });
  cleanup.push(() => {
    watch.unsubscribe();
    runtime.openWork.close(model);
    runtime.setSession(null);
  });
  const choices = await ready.promise;
  const jobs = localJobsFor(model);
  return {
    jobs,
    model,
    choices,
    resolutions,
    entry,
    options,
    access,
    runtime,
    distributions,
    start: () => jobs.start("plate1", choices),
    supply(value: BrowserSliceGrant | undefined) {
      grant = value;
    },
  };
}

test("no selection, a foreign model or a retired preference cannot request a grant", async () => {
  const { model, jobs, entry, choices, start, resolutions, runtime } = await setup();
  await start();
  expect(jobs.state("plate1")).toEqual({ status: "refused", reason: "selection" });
  expect(model.plans.changed("plate1")).toBe(false);
  const other = await twoPlates();
  cleanup.push(() => other.close());
  other.plans.select("plate1", entry.selection);
  await localJobsFor(other).start("plate1", choices);
  expect(localJobsFor(other).state("plate1")).toEqual({ status: "refused", reason: "access-lost" });
  model.plans.select("plate1", entry.selection);
  runtime.setSession({ epoch: 2, access: { role: "admin", profile, version: 2 } });
  await start();
  expect(jobs.state("plate1")).toEqual({ status: "refused", reason: "unavailable" });
  expect(resolutions).toEqual([]);
});

test("the host cannot substitute another eligible build or profile, even within the same distribution", async () => {
  const { model, jobs, entry, options, start, distributions, supply } = await setup();
  const { engine } = options;
  const selection = { ...engine.selection, format: "bgcode" };
  const changed = { ...engine, selection };
  const other = await describeLocal(changed);
  if (other.status !== "ready") throw new Error(other.reason);
  const stock = distributions.get("one");
  const original = stock?.builds[0];
  if (!stock || !original) throw new Error("Missing fixture build");
  stock.builds.push({ ...original, key: other.selection.key });
  model.plans.select("plate1", entry.selection);
  const reads: string[] = [];
  supply({
    ...options,
    engine: changed,
    source(pin) {
      reads.push(pin.id);
      return options.source();
    },
  });
  await start();
  expect(jobs.state("plate1")).toEqual({ status: "refused", reason: "selection" });
  expect(model.plans.read("plate1")?.selection).toEqual(entry.selection);
  expect(reads).toEqual([]);
});

test("missing, malformed or expired grants refuse without fallback; only an explicit retry can recover", async () => {
  const { model, jobs, entry, options, start, resolutions, supply, access } = await setup();
  model.plans.select("plate1", entry.selection);
  supply(undefined);
  await start();
  expect(jobs.state("plate1")).toEqual({ status: "refused", reason: "unavailable" });
  supply({ ...options, engine: { ...options.engine, maxOutputBytes: 0 } });
  await start();
  expect(jobs.state("plate1")).toEqual({ status: "refused", reason: "unavailable" });
  supply({ ...options, lifetime: AbortSignal.abort() });
  await start();
  expect(jobs.state("plate1")).toEqual({ status: "refused", reason: "access-lost" });
  supply(options);
  expect(jobs.completed("plate1")).toBeUndefined();
  await start();
  expect(jobs.state("plate1")).toEqual({ status: "complete" });
  expect(resolutions).toEqual(Array(4).fill(entry.selection));
  access.abort();
  expect(jobs.state("plate1")).toEqual({ status: "idle" });
  expect(jobs.completed("plate1")).toBeUndefined();
});
