import { afterEach, beforeEach, expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { Evaluator, type Job, type Recipe } from "@prism3d/cad-sdk";
import type { Adapter } from "@prism3d/cad-sdk/adapter";
import { type ComparisonResult, compareCandidate } from "@prism3d/cad-sdk/comparison";
import { meshFormat } from "@prism3d/cad-sdk/manifold";
import { digestOf } from "@prism3d/shared/cad/result";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { waitFor } from "@testing-library/dom";
import { OtherEngine } from "../../build/__tests__/steps";
import { buildStep } from "../../build/build-step";
import { EMPTY_DESIGN } from "../../design/design";
import { evaluationEnvelope, evaluationInput } from "../../design/evaluation";
import { StepTypes } from "../../design/step-types";
import { rectangle } from "../../engine/__tests__/model";
import { LocalWorker } from "../../open/__tests__/workers";
import { OpenDesign } from "../../open/open-design";
import { readPackage } from "../../package/package";
import { compareDesignCandidate } from "../compare-design";

const cleanup: (() => void)[] = [];
const { Blob: testBlob } = globalThis;
beforeEach(() => Object.assign(globalThis, { Blob: NativeBlob }));
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  Object.assign(globalThis, { Blob: testBlob });
});

const step = "s_fixture";
const adoptedPins = { engine: "a".repeat(64), adapter: "b".repeat(64), extension: "c".repeat(64) };
const nextPins = { engine: "d".repeat(64), adapter: "e".repeat(64), extension: "f".repeat(64) };
const signature = { operation: "fixture.tetrahedron", version: 1, inputs: ["fixture.scale"], outputs: [meshFormat] };
const limits = { maxInputBytes: 64, maxOutputBytes: 256, maxWorkingBytes: 4096, timeoutMs: 2000 };

function mesh(x: number, next: boolean) {
  const points = next ? [2, 0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0] : [0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, 2];
  const faces = next ? [0, 1, 2, 3, 1, 0, 3, 0, 2, 3, 2, 1] : [0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3];
  return new Blob([
    new Uint32Array([4, 4]),
    new Float32Array(points.map((p, i) => (i % 3 === 0 ? p + x : p))),
    new Uint32Array(faces),
  ]);
}

function reply(job: Job, data: Blob) {
  return {
    ok: true as const,
    id: job.id,
    recipeSha256: job.recipeSha256,
    outputs: job.recipe.outputs.map((p) => ({ ...p, data })),
  };
}

function candidateAdapter(displacement: number): Adapter {
  return {
    description: { pins: nextPins, operations: [signature] },
    requirements: () => ({ errorMm: 0.001, workingBytes: 4096, outputBytes: 256 }),
    open() {
      return { run: async (job) => reply(job, mesh(displacement, true)), dispose: () => undefined };
    },
  };
}

async function baseRecipe() {
  const source = new TextEncoder().encode("2");
  const file = digestOf(source);
  const files = new Map([[file, source]]);
  const sources = [new Blob([source])];
  const recipe: Recipe = {
    protocol: 1,
    operation: signature.operation,
    version: signature.version,
    pins: adoptedPins,
    parameters: {},
    toleranceMm: 0.01,
    inputs: [
      {
        id: "size",
        representation: "fixture.scale",
        space: "design",
        units: "mm",
        references: ["size/ref"],
        bytes: source.length,
        sha256: file,
      },
    ],
    outputs: [{ id: "body", representation: meshFormat }],
  };
  const json = JSON.stringify(recipe, null, 2);
  const evaluator = new Evaluator({ pins: adoptedPins, operations: [signature] }, limits, async (job) =>
    reply(job, mesh(0, false)),
  );
  const adopted = await evaluator.evaluate(json, sources);
  if (!adopted.ok) throw new Error(adopted.reason);
  const initial = evaluationInput(json, adopted.provenance, files);
  if (!initial.ok) throw new Error("Initial fixture could not enter CAD history");
  return { files, sources, json, adopted, initial: initial.value };
}

async function setup() {
  const { files, sources, json, adopted, initial } = await baseRecipe();
  const types = new StepTypes([
    buildStep({
      ...evaluationEnvelope,
      run(_input, site) {
        const shape = site.engine.extrude(site.step, rectangle({ x: 0, y: 0, z: 0, width: 2, depth: 2 }), 2);
        return { bodies: new Map([[`${site.step}/1`, shape]]) };
      },
    }),
  ]);
  const design = new OpenDesign(
    "Comparison fixture",
    EMPTY_DESIGN,
    {},
    () =>
      new LocalWorker({
        types,
        start: async () => new OtherEngine(),
      }),
  );
  cleanup.push(() => design.close());
  const ready = () => waitFor(() => expect(design.shown.view?.number).toBe(design.shown.state.number));
  await ready();
  const add = { type: "step.add", id: step, step: "evaluation", name: "Fixture body", input: initial.input };
  expect(await design.run(add, initial.files)).toMatchObject({ ok: true });
  await ready();
  const runtime = new BrowserRuntime({ installed: [] });
  runtime.setSession({ epoch: 1, access: { role: "user", profile: "maker", version: 1, printer_ids: [] } });
  runtime.openWork.hold(design);
  cleanup.push(() => {
    runtime.openWork.end();
    runtime.setSession(null);
  });
  const lifetime = new AbortController();
  const purpose = new AbortController();
  const request = {
    step,
    files,
    json,
    adopted,
    sources,
    required: [signature],
    resolve: () => ["size/candidate"],
    maxVolumeChangeMm3: 0.01,
  };
  type Candidate = Parameters<typeof compareDesignCandidate>[4];
  const compare = (displacement = 0, run?: Candidate["compare"]) =>
    compareDesignCandidate(runtime, design, purpose.signal, request, {
      pins: nextPins,
      lifetime: lifetime.signal,
      compare:
        run ??
        ((given, grant, cancel) => compareCandidate(given, candidateAdapter(displacement), limits, grant, cancel)),
    });
  async function packed() {
    const blob = await design.pack();
    const result = blob && (await readPackage(blob, types));
    if (result?.status !== "ready") throw new Error("Expected a CAD package");
    return result;
  }
  return { design, lifetime, purpose, compare, ready, packed, json, adopted, runtime };
}

test("comparison leaves the adopted step intact until one confirmed edit, then Undo restores its original bytes", async () => {
  const { design, compare, ready, packed, json, adopted } = await setup();
  const before = design.shown.state;
  const result = await compare();
  if (!result.ok) throw new Error(result.reason);
  expect(result.current()).toMatchObject({ ok: true, compatible: true, changes: [{ id: "body", changed: true }] });
  expect(design.shown.state).toEqual(before);
  expect(design.shown.view?.bodies).toEqual([`${step}/1`]);
  expect(await result.adopt()).toMatchObject({ ok: true });
  await ready();
  const changed = await packed();
  const digest = changed.design.steps[0]?.input["recipe"];
  if (typeof digest !== "string") throw new Error("Missing candidate recipe");
  expect(digest).not.toBe(adopted.provenance.recipeSha256);
  expect(new TextDecoder().decode(changed.files.get(digest))).toContain(nextPins.engine);
  expect(await result.adopt()).toEqual({ ok: false, reason: "stale" });
  design.undo();
  await ready();
  const restored = await packed();
  expect(restored.design).toEqual(before.design);
  expect(new TextDecoder().decode(restored.files.get(adopted.provenance.recipeSha256))).toBe(json);
});

test("incompatible results remain reviewable but cannot change history", async () => {
  const { design, compare } = await setup();
  const before = design.shown.state;
  const result = await compare(1);
  if (!result.ok) throw new Error(result.reason);
  expect(result.current()).toMatchObject({ ok: true, compatible: false });
  expect(await result.adopt()).toEqual({ ok: false, reason: "unsupported" });
  expect(design.shown.state).toEqual(before);
});

test("a late reply after a design edit and a compatible reply after withdrawal cannot be adopted", async () => {
  const { compare, design, ready, lifetime } = await setup();
  const late = Promise.withResolvers<ComparisonResult>();
  const pending = compare(0, () => late.promise);
  expect(await design.run({ type: "parameter.add", name: "wall", kind: "length", value: "2 mm" })).toMatchObject({
    ok: true,
  });
  late.resolve({ ok: false, reason: "failed" });
  expect(await pending).toEqual({ ok: false, reason: "stale" });
  await ready();
  const result = await compare();
  if (!result.ok) throw new Error(result.reason);
  lifetime.abort();
  expect(result.current()).toEqual({ ok: false, reason: "withdrawn" });
  expect(await result.adopt()).toEqual({ ok: false, reason: "withdrawn" });
});

test("unauthorized and superseded comparisons never start or retain a usable report", async () => {
  const { compare, purpose, runtime } = await setup();
  const first = await compare();
  if (!first.ok) throw new Error(first.reason);
  const second = await compare();
  if (!second.ok) throw new Error(second.reason);
  expect(first.current()).toEqual({ ok: false, reason: "cancelled" });
  purpose.abort();
  expect(second.current()).toEqual({ ok: false, reason: "stale" });
  expect(await compare()).toEqual({ ok: false, reason: "stale" });
  runtime.setSession(null);
  let ran = false;
  expect(
    await compare(0, async () => {
      ran = true;
      return { ok: false, reason: "failed" };
    }),
  ).toEqual({ ok: false, reason: "withdrawn" });
  expect(ran).toBe(false);
});

test("missing reference, different candidate pins and stale adopted receipts never become editable", async () => {
  const { compare, design, ready } = await setup();
  const original = design.shown.state;
  const alternate = candidateAdapter(0);
  expect(
    await compare(0, (given, grant, cancel) =>
      compareCandidate({ ...given, resolve: () => [] }, alternate, limits, grant, cancel),
    ),
  ).toMatchObject({ ok: false, reason: "missing-reference" });
  expect(
    await compare(0, async (given, grant, cancel) => {
      const report = await compareCandidate(given, alternate, limits, grant, cancel);
      if (!report.ok) return report;
      const { candidate } = report;
      return {
        ...report,
        candidate: {
          ...candidate,
          provenance: { ...candidate.provenance, recipe: { ...candidate.provenance.recipe, pins: adoptedPins } },
        },
      };
    }),
  ).toEqual({ ok: false, reason: "invalid-result" });
  expect(design.shown.state).toEqual(original);
  design.undo();
  await ready();
  expect(await compare()).toEqual({ ok: false, reason: "stale" });
});
