import { afterEach, expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { ModelReader } from "../../open/open-model";
import { describeLocal, type LocalJob } from "../plate";
import { registry, restoreRegistry } from "./bun-registry";
import { available, catalog, description } from "./metadata";
import { fixture } from "./signed";

afterEach(restoreRegistry);

const file = new NativeBlob([
  `solid part
  facet normal 0 0 1
    outer loop
      vertex 1 2 3
      vertex 4 2 3
      vertex 1 8 3
    endloop
  endfacet
endsolid part`,
]);

async function setup() {
  const runtime = new BrowserRuntime({ installed: [] });
  runtime.setSession({ epoch: 1, access: { role: "user", profile: "fixture", version: 1, printer_ids: [] } });
  const item = fixture(description, "one", 25);
  const { channel, reads } = registry([item]);
  const listed = await describeLocal(item.engine);
  if (listed.status !== "ready") throw new Error(listed.reason);
  const cancel = new AbortController();
  const lifetime = runtime.sessionSignal;
  if (!lifetime) throw new Error("Expected test session");
  const options: LocalJob = {
    availability: () => available(listed.selection),
    lifetime,
    cancel: cancel.signal,
    timeoutMs: 5000,
    source: (pin) => ({
      profiles: async () => catalog,
      worker: async () => channel(item, pin, lifetime, item.pin),
    }),
  };
  const reader = new ModelReader(runtime.openWork);
  const model = reader.open("part.stl", file);
  await model.opened;
  model.plans.select(1, listed.selection);
  const run = (changes: Partial<LocalJob> = {}) => listed.slice(model.plans, 1, { ...options, ...changes });
  return { reader, model, run, runtime, cancel, reads, listed };
}

test("unavailable preferences stop a slice before reading packages and a fresh choice can recover", async () => {
  const { reader, model, run, reads, listed } = await setup();
  try {
    expect(await run({ availability: () => undefined })).toEqual({ status: "refused", reason: "unavailable" });
    expect(model.plans.read(1)?.selection).toEqual(listed.selection);
    expect(reads).toEqual([]);
    expect(await run()).toMatchObject({ status: "complete" });
  } finally {
    reader.cancel();
  }
});

test("disabling a selected engine after listing prevents even profile access", async () => {
  const { reader, model, run, reads, listed } = await setup();
  try {
    const picker = available(listed.selection);
    picker.enabled.clear();
    const accesses: string[] = [];
    const result = await run({
      availability: () => picker,
      source(pin) {
        accesses.push(pin.id);
        throw new Error("disabled engine accessed");
      },
    });
    expect(result).toMatchObject({ status: "refused", reason: "disabled", action: "settings" });
    expect([accesses, reads]).toEqual([[], []]);
    expect(model.plans.read(1)?.selection).toEqual(listed.selection);
  } finally {
    reader.cancel();
  }
});

test("a stopped worker cannot replace the editable STL or prevent an explicit retry", async () => {
  const { reader, model, run, cancel, reads } = await setup();
  try {
    const before = await model.preview(1);
    const result = await run({ onEvent: () => cancel.abort() });
    expect(result).toEqual({ status: "refused", reason: "cancelled" });
    expect(before?.result.status).toBe("ready");
    expect((await model.preview(1))?.result).toEqual(before?.result);
    const retry = await run({ cancel: new AbortController().signal });
    if (retry.status !== "complete") throw new Error(retry.reason);
    expect(new Float32Array(await retry.file.arrayBuffer())).toEqual(new Float32Array([1, 2, 3, 4, 2, 3, 1, 8, 3]));
    expect(reads.length).toBe(2);
    reader.cancel();
    expect(retry.current()).toBe(false);
  } finally {
    reader.cancel();
  }
});

test("signed-out and cancelled requests never load assets; logout on progress discards the result", async () => {
  const { reader, run, runtime, reads } = await setup();
  try {
    expect(await run({ lifetime: null })).toEqual({ status: "refused", reason: "access-lost" });
    expect(await run({ cancel: AbortSignal.abort() })).toEqual({ status: "refused", reason: "cancelled" });
    expect(reads).toEqual([]);
    expect(await run({ onEvent: () => runtime.setSession(null) })).toEqual({
      status: "refused",
      reason: "access-lost",
    });
  } finally {
    reader.cancel();
  }
});

test("an edit after dispatch invalidates the in-flight recipe even if the selected build stays the same", async () => {
  const { reader, model, run } = await setup();
  try {
    const result = await run({ onEvent: () => model.plans.edit(1, { materials: [0], layerHeights: [] }) });
    expect(result).toEqual({ status: "refused", reason: "stale" });
    expect(model.plans.read(1)?.revision).toBe(2);
  } finally {
    reader.cancel();
  }
});
