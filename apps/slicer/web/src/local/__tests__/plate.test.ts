import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { EditorDocument, type EditorPlateId } from "../../open/editor-document";
import { PlatePlans, type Selection } from "../../open/plate-plans";
import { describeLocal, type LocalJob } from "../plate";
import { registry, restoreRegistry } from "./bun-registry";
import { catalog, description, job } from "./metadata";
import { fixture } from "./signed";

afterEach(restoreRegistry);

const { distribution, profiles, target, build } = description.selection;
const part = {
  id: "i0.p0.f0",
  mesh: "mesh0",
  kind: "solid",
  material: 0,
  transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0],
  paint: [],
};
const snapshot = {
  id: "plate1",
  units: "mm",
  materials: [0],
  objects: [{ id: "i0", parts: [part] }],
  layerHeights: [],
};
const triangle = new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
function session() {
  const document = new EditorDocument(
    () => true,
    () => {},
  );
  document.open([
    { number: 1, name: null },
    { number: 2, name: null },
  ]);
  return new PlatePlans(undefined, document, async () => ({
    plate: JSON.stringify(snapshot),
    meshes: new Map([["mesh0", triangle.slice()]]),
  }));
}

test("the exact plate key and verifier pin use SDK-normalized metadata, not JSON insertion order", async () => {
  const listed = await describeLocal(description);
  if (listed.status !== "ready") throw new Error(listed.reason);
  const combination = JSON.stringify([distribution, profiles, target, "fixture"]);
  expect(listed.pin).toEqual({
    id: "one.package",
    version: "1",
    sha256: build.manifestSha256,
    runtime: "slice-v1",
    adapterSha256: build.adapterSha256,
    artifactSha256: build.artifactSha256,
    distributionId: "one",
    catalogSha256: profiles.catalogSha256,
    combinationSha256: createHash("sha256").update(combination).digest("hex"),
  });
  const reordered = { nozzleMicrons: 400, printer: "fixture" };
  const other = await describeLocal({ ...description, selection: { ...description.selection, target: reordered } });
  expect(other).toMatchObject({ pin: listed.pin, selection: listed.selection });
});

test("the generic serial runtime and foreign or malformed profile pins are not slice-v1", async () => {
  for (const change of [
    { build: { ...build, runtime: "serial-v1" } },
    { profiles: { ...profiles, distributionId: "other" } },
    { profiles: { ...profiles, catalogSha256: "bad" } },
  ]) {
    expect(await describeLocal({ ...description, selection: { ...description.selection, ...change } })).toEqual({
      status: "refused",
      reason: "selection",
    });
  }
});

test("a changed build cannot prepare a saved plate or request its profiles", async () => {
  const plans = session();
  const listed = await describeLocal(description);
  if (listed.status !== "ready") throw new Error(listed.reason);
  plans.select("plate1", listed.selection);
  const changed = { ...build, adapterSha256: "7".repeat(64) };
  const engine = { ...description, selection: { ...description.selection, build: changed } };
  const other = await describeLocal(engine);
  if (other.status !== "ready") throw new Error(other.reason);
  const reads: string[] = [];
  const source = () => {
    reads.push("profiles");
    return job().source();
  };
  expect(await other.slice(plans, "plate1", { ...job(other.selection), source })).toEqual({
    status: "refused",
    reason: "selection",
  });
  expect(reads).toEqual([]);
  expect(plans.read("plate1")?.selection).toEqual(listed.selection);
});

async function select(plans: PlatePlans, engine = description, plate: EditorPlateId = "plate1") {
  const listed = await describeLocal(engine);
  if (listed.status !== "ready") throw new Error(listed.reason);
  plans.select(plate, listed.selection);
  return listed;
}

function signedJobs() {
  const alpha = fixture(description, "one", 25);
  const beta = fixture(description, "two", 50);
  const { reads, channel } = registry([alpha, beta]);
  const sessionAccess = new AbortController();
  const progress: number[] = [];
  const profilesRead: string[] = [];
  function work(item: typeof alpha, selections: Selection[], allowed = true): LocalJob {
    return {
      ...job(...selections),
      lifetime: sessionAccess.signal,
      onEvent(event) {
        if (event.op === "progress") progress.push(event.percent);
      },
      source: (pin) => ({
        async profiles(selected) {
          profilesRead.push(selected.distribution.id);
          return { ...catalog, distributionId: item.pin.distributionId };
        },
        async worker() {
          return channel(item, pin, sessionAccess.signal, allowed ? item.pin : null);
        },
      }),
    };
  }
  return { alpha, beta, work, progress, profilesRead, reads, sessionAccess };
}

test("only explicit use loads the chosen signed module; editing a sibling leaves the first result current", async () => {
  const plans = session();
  const { alpha, beta, work, progress, reads, profilesRead, sessionAccess } = signedJobs();
  const a = await select(plans, alpha.engine);
  const b = await select(plans, beta.engine, "plate2");
  expect([reads, profilesRead]).toEqual([[], []]);
  const enabled = [a.selection, b.selection];
  const first = await a.slice(plans, "plate1", work(alpha, enabled));
  if (first.status !== "complete") throw new Error(first.reason);
  expect(first.result.recipe.selection.distribution.id).toBe("one");
  expect(first.result.output).toEqual({ bytes: 36, sha256: createHash("sha256").update(triangle).digest("hex") });
  expect(new Uint8Array(await first.file.arrayBuffer())).toEqual(triangle);
  expect(progress).toEqual([25]);
  expect(reads).toEqual([`/fixture/${alpha.pin.sha256}.bin`]);
  expect(profilesRead).toEqual(["one", "one"]);
  const second = await b.slice(plans, "plate2", work(beta, enabled));
  if (second.status !== "complete") throw new Error(second.reason);
  expect(second.result.recipe.selection.distribution.id).toBe("two");
  expect(reads).toEqual([`/fixture/${alpha.pin.sha256}.bin`, `/fixture/${beta.pin.sha256}.bin`]);
  expect(progress).toEqual([25, 50]);
  plans.edit("plate2", { materials: [0], layerHeights: [] });
  expect(second.current()).toBe(false);
  expect(first.current()).toBe(true);
  sessionAccess.abort();
  expect(first.current()).toBe(false);
});

test("a signed catalog without qualification cannot dispatch, and an explicit retry can succeed", async () => {
  const plans = session();
  const { alpha, work, reads } = signedJobs();
  const listed = await select(plans, alpha.engine);
  expect(await listed.slice(plans, "plate1", work(alpha, [listed.selection], false))).toMatchObject({
    status: "refused",
    reason: "engine",
    diagnostic: { code: "unqualified" },
  });
  expect(reads).toEqual([]);
  expect((await listed.slice(plans, "plate1", work(alpha, [listed.selection]))).status).toBe("complete");
});

test("an edit, cancellation or session withdrawal while loading profiles cannot start a worker", async () => {
  for (const reason of ["stale", "cancelled", "access-lost"] as const) {
    const plans = session();
    const listed = await select(plans);
    const lifetime = new AbortController();
    const cancel = new AbortController();
    const ready = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const source = () => ({
      ...job().source(),
      async profiles(_: unknown, signal: AbortSignal) {
        ready.resolve();
        signal.addEventListener("abort", () => stopped.resolve(), { once: true });
        await stopped.promise;
        return catalog;
      },
    });
    const result = listed.slice(plans, "plate1", {
      ...job(listed.selection),
      source,
      lifetime: lifetime.signal,
      cancel: cancel.signal,
    });
    await ready.promise;
    if (reason === "stale") plans.edit("plate1", { materials: [0], layerHeights: [] });
    else if (reason === "cancelled") cancel.abort();
    else lifetime.abort();
    expect(await result).toEqual({ status: "refused", reason });
    await stopped.promise;
  }
});

test("the SDK validates overrides and rechecks resolved profiles before the worker loads", async () => {
  const plans = session();
  const listed = await select(plans);
  const { selection } = listed;
  const overrides = { distributionId: "one", machine: {}, process: { walls: 7 }, filaments: [{}], local: {} };
  plans.configure("plate1", selection, overrides);
  expect(await listed.slice(plans, "plate1", job(selection))).toEqual({
    status: "refused",
    reason: "settings",
    at: "process.walls",
  });
  plans.configure("plate1", selection, { ...overrides, process: {} });
  const values = [catalog, { ...catalog, catalogSha256: "0".repeat(64) }];
  const source = () => ({ ...job().source(), profiles: async () => values.shift() ?? catalog });
  expect(await listed.slice(plans, "plate1", { ...job(selection), source })).toEqual({
    status: "refused",
    reason: "invalid-profile",
  });
});

test("profile mismatch, oversize input and an absent channel have distinct outcomes", async () => {
  const plans = session();
  const listed = await select(plans);
  const source = () => ({
    ...job().source(),
    profiles: async () => ({ ...catalog, distributionId: "two" }),
  });
  expect(await listed.slice(plans, "plate1", { ...job(listed.selection), source })).toEqual({
    status: "refused",
    reason: "invalid-profile",
  });
  const small = await select(plans, { ...description, maxInputBytes: 35 });
  expect(await small.slice(plans, "plate1", job(small.selection))).toEqual({ status: "refused", reason: "too-large" });
  expect(await listed.slice(plans, "plate1", job(listed.selection))).toEqual({
    status: "refused",
    reason: "unavailable",
  });
});
