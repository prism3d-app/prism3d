import { expect, spyOn, test } from "bun:test";
import { FILES } from "@prism3d/shared/cad";
import { waitFor } from "@testing-library/dom";
import { OcctKernel } from "occt-wasm";
import { OtherEngine } from "../../build/__tests__/steps";
import { type BuildStep, buildStep } from "../../build/build-step";
import { Builder } from "../../build/builder";
import type { SingleCommand } from "../../design/apply";
import { type Design, EMPTY_DESIGN, type Step } from "../../design/design";
import { readDesign, writeDesign } from "../../design/document";
import { StepTypes } from "../../design/step-types";
import { freshStorage } from "../../drafts/__tests__/fresh";
import { discardSaved, keepDraft, listDrafts, readDraft } from "../../drafts/drafts";
import { referenceTo } from "../../engine/find";
import { OcctEngine } from "../../engine/occt";
import { LocalWorker } from "../../open/__tests__/workers";
import { OpenDesign } from "../../open/open-design";
import { type FromWorker, type Shown, WorkerSide } from "../../open/worker-side";
import { digestOfDesign, forged, pyramid, saved } from "../../package/__tests__/fixtures";
import { type PackageContent, readPackage } from "../../package/package";
import { STEP_TYPES } from "../../step-types";
import { importStep } from "../import-step";
import { fixture } from "./fixtures";

const wasm = await Bun.file(new URL(import.meta.resolve("occt-wasm/dist/occt-wasm.wasm"))).arrayBuffer();
const assemblyDigest = "b57f6b685994e0fb3305243de5bff74a357736f7be98175a754e6e2b808eaabe";
const fixed: Step = {
  type: "import",
  version: 1,
  enabled: true,
  madeBy: "person",
  id: "s_assembly",
  name: "Assembly",
  input: { file: assemblyDigest },
};
const imported: Design = { ...EMPTY_DESIGN, steps: [fixed] };

// The STEP replay foundation doesn't depend on the production Cut step's schema.
const drill = buildStep({
  type: "test-drill",
  version: 1,
  fields: { target: { kind: "reference", to: ["body"] } },
  run({ target }, site) {
    const input = site.body(target);
    const tool = site.engine.extrude(
      site.step,
      { plane: "xy", offset: 0, curves: [{ kind: "circle", item: "rim", centre: [45, 10], radius: 2 }] },
      30,
    );
    const cuts = site.engine.combine("cut", input, tool);
    const [cut] = cuts;
    if (!cut || cuts.length !== 1) throw new Error("The drill should leave one body");
    return { bodies: new Map(site.bodies).set(target.body, cut) };
  },
});

function worker(types = STEP_TYPES, onFault?: (error: unknown) => void) {
  const messages: FromWorker[] = [];
  const listeners = new Set<(entry: FromWorker) => void>();
  const fault = Promise.withResolvers<never>();
  // Route an unexpected worker failure to the waiting test instead of an unhandled rejection between requests.
  void fault.promise.catch(() => undefined);
  const side = new WorkerSide({
    types,
    start: () => OcctEngine.start(wasm),
    keep: keepDraft,
    discard: discardSaved,
    onFault: onFault ?? fault.reject,
    send(message) {
      messages.push(message);
      for (const listen of listeners) listen(message);
    },
  });
  const ofType = <T extends FromWorker["type"]>(
    type: T,
    entry: FromWorker,
  ): entry is Extract<FromWorker, { type: T }> => entry.type === type;
  const take = <T extends FromWorker["type"]>(type: T) => {
    const message = messages.filter((entry) => ofType(type, entry)).at(-1);
    if (!message) throw new Error(`No ${type} message`);
    return message;
  };
  async function when<T extends FromWorker["type"]>(
    type: T,
    fits: (entry: Extract<FromWorker, { type: T }>) => boolean,
  ) {
    const right = (entry: FromWorker): entry is Extract<FromWorker, { type: T }> => ofType(type, entry) && fits(entry);
    const already = messages.findLast(right);
    if (already) return already;
    const next = Promise.withResolvers<Extract<FromWorker, { type: T }>>();
    const listen = (entry: FromWorker) => {
      if (right(entry)) next.resolve(entry);
    };
    listeners.add(listen);
    try {
      return await Promise.race([next.promise, fault.promise]);
    } finally {
      listeners.delete(listen);
    }
  }
  let id = 0;
  return {
    side,
    take,
    when,
    async shown(number = 1): Promise<Shown> {
      const { shown } = await when("shown", ({ shown }) => shown.state.number === number && !shown.isBuilding);
      return shown;
    },
    run(command: SingleCommand) {
      side.receive({ type: "run", id: ++id, seen: take("shown").shown.state.number, command });
      return take("answer").outcome;
    },
    measure(body: string) {
      side.receive({
        type: "measure",
        id: ++id,
        seen: take("shown").shown.view?.number ?? 0,
        picks: [{ body, kind: "body", index: 0 }],
      });
      return take("measured").measurement;
    },
    async pack() {
      const request = ++id;
      side.receive({ type: "pack", id: request });
      const { file } = await when("packed", ({ id }) => id === request);
      if (!file) throw new Error("The design does not fit in a package");
      return file;
    },
  };
}

test("inspection sees the placed solids, and editing packs their exact source without reading them again", async () => {
  const opened = worker();
  const source = fixture("assembly");
  opened.side.receive({ type: "inspect-step", file: source, name: "Sensor assembly.step" });
  const before = await opened.when("step-inspected", () => true);
  expect(before.inspection).toEqual({ units: ["mm"], sizeMm: [50, 20, 30], names: ["Block 1", "Block 2"] });
  // With the reader unavailable after inspection, acceptance can only work from the solids already held.
  const reader = spyOn(OcctKernel.prototype, "importXCAFFromSTEP").mockImplementation(() => {
    throw new Error("The inspected STEP exchange must not be read again");
  });
  try {
    opened.side.receive({ type: "open-step" });
    const { state, view, failures } = await opened.shown();
    const [step] = state.design.steps;
    if (!step) throw new Error("The import is missing");
    expect(state.design.steps).toEqual([{ ...fixed, id: step.id, name: "Sensor assembly.step" }]);
    expect(failures.size).toBe(0);
    const packed = await readPackage(await opened.pack(), STEP_TYPES);
    if (packed.status !== "ready") throw new Error(packed.status);
    expect([...packed.files]).toEqual([[assemblyDigest, await source.bytes()]]);
    expect(packed.design).toEqual(before.design);
    const ids: [string, string] = [`${step.id}/1`, `${step.id}/2`];
    expect(state.design.bodies).toEqual([
      { id: ids[0], name: "Block 1" },
      { id: ids[1], name: "Block 2" },
    ]);
    expect(view?.bodies).toEqual(ids);
    expect(packed.result?.bodies.map(({ id }) => id)).toEqual(ids);
  } finally {
    reader.mockRestore();
    opened.side.receive({ type: "close" });
  }
});

test("an externally referenced STEP is refused before a design opens", async () => {
  const opened = worker();
  const file = new Blob(["ISO-10303-21;\nREFERENCE;\nENDSEC;\nEND-ISO-10303-21;"]);
  opened.side.receive({ type: "inspect-step", file, name: "External.step" });
  expect(await opened.when("step-refused", () => true)).toEqual({ type: "step-refused", reason: "unsafe" });
  const source = fixture("assembly");
  opened.side.receive({ type: "inspect-step", file: source, name: "Sensor assembly.step" });
  await opened.when("step-inspected", () => true);
  opened.side.receive({ type: "open-step" });
  const { state, view } = await opened.shown();
  const step = state.design.steps[0];
  if (!step) throw new Error("The import is missing after retry");
  expect(view?.bodies).toEqual([`${step.id}/1`, `${step.id}/2`]);
  opened.side.receive({ type: "close" });
});

test("restoring an accepted STEP keeps the first step's ID and changes already made", async () => {
  const opened = worker();
  const design: Design = { ...imported, steps: [{ ...fixed, name: "Renamed original" }] };
  opened.side.receive({ type: "restore-step", file: fixture("assembly"), design, number: 4 });
  const restored = await opened.shown(4);
  expect(restored.state).toEqual({ number: 4, design });
  expect(restored.view?.bodies).toEqual(["s_assembly/1", "s_assembly/2"]);
  opened.side.receive({ type: "close" });
});

test("a damaged STEP snapshot cannot restore the accepted design", async () => {
  const opened = worker();
  const file = new Blob(["not STEP"]);
  opened.side.receive({ type: "restore-step", file, design: imported });
  expect(await opened.when("refused", () => true)).toEqual({ type: "refused", reason: "damaged" });
  opened.side.receive({ type: "close" });
});

test("an unexpected reader fault during recovery is not reported as a damaged STEP snapshot", async () => {
  const failure = new Error("Reader fault");
  class BrokenSnapshot extends Blob {
    override arrayBuffer() {
      return Promise.reject(failure);
    }
  }
  const faults: unknown[] = [];
  const opened = worker(STEP_TYPES, (error) => faults.push(error));
  opened.side.receive({ type: "restore-step", file: new BrokenSnapshot(), design: imported });
  expect(await opened.when("refused", () => true)).toEqual({ type: "refused", reason: "failed" });
  expect(faults).toEqual([failure]);
  opened.side.receive({ type: "close" });
});

test("an inspected STEP keeps no draft until accepted, and worker recovery never rereads the picker file", async () => {
  freshStorage();
  const received = await fixture("assembly").bytes();
  let available = true;
  class PickerFile extends Blob {
    override arrayBuffer() {
      if (!available) throw new DOMException("The file has been moved", "NotReadableError");
      return super.arrayBuffer();
    }
  }
  const file = new PickerFile([received]);
  const workers: LocalWorker[] = [];
  const open = new OpenDesign("Assembly", { stepFile: file, sourceName: "Assembly.step" }, { profile: "maker" }, () => {
    const worker = new LocalWorker({ start: () => OcctEngine.start(wasm) });
    workers.push(worker);
    return worker;
  });
  try {
    expect(await open.inspected).toMatchObject({ sizeMm: [50, 20, 30] });
    expect(await listDrafts("maker")).toEqual([]);
    expect(open.acceptStep()).toBe(true);
    // Stop before the editor receives any messages from this worker.
    available = false;
    workers[0]?.break();
    open.retry();
    await waitFor(() => expect(open.shown).toMatchObject({ isBuilding: false, kept: "kept" }));
    const [step] = open.shown.state.design.steps;
    if (!step || !open.shown.draft) throw new Error("The accepted import was not recovered");
    expect(open.shown.view?.bodies).toEqual([`${step.id}/1`, `${step.id}/2`]);
    const draft = await readDraft(open.shown.draft, "maker");
    if (!draft) throw new Error("The import was not kept");
    const packaged = await readPackage(draft.file, STEP_TYPES);
    if (packaged.status !== "ready") throw new Error(packaged.status);
    expect([...packaged.files]).toEqual([[assemblyDigest, received]]);
  } finally {
    open.close();
  }
});

test("a STEP design without a preview reopens on placed solids that can be cut by body ID", async () => {
  const opened = worker(new StepTypes<BuildStep>([importStep, drill]));
  const bytes = await fixture("assembly").bytes();
  const file = await saved({ design: imported, files: new Map([[assemblyDigest, bytes]]) });
  opened.side.receive({ type: "read", file });
  const { view } = await opened.shown();
  expect(view?.bodies).toEqual(["s_assembly/1", "s_assembly/2"]);
  expect(opened.measure("s_assembly/2")).toEqual({ kind: "body", sizeMm: [10, 20, 30], volumeMm3: 6000 });
  const initial = opened.take("drawn");
  const original = initial.status === "ready" && initial.bodies[1]?.parts?.topology;
  if (!original) throw new Error("The placed occurrence was not drawn");
  const beforeNames = original.faces.flatMap(({ names }) => names);
  for (const kind of ["face", "edge", "corner"] as const) {
    expect(referenceTo([original], kind, { body: 0, index: 0 })?.kind).toBe(kind);
  }

  const input = { target: { kind: "body", body: "s_assembly/2" } };
  const outcome = opened.run({ type: "step.add", id: "s_drill", step: "test-drill", name: "Drill", input });
  expect(outcome).toEqual({ ok: true, value: ["s_drill"] });
  const after = await opened.shown(2);
  expect(after.view?.bodies).toEqual(["s_assembly/1", "s_assembly/2"]);
  expect(after.failures.size).toBe(0);
  expect(opened.measure("s_assembly/1")).toEqual({ kind: "body", sizeMm: [10, 20, 30], volumeMm3: 6000 });
  const drilled = opened.measure("s_assembly/2");
  if (drilled?.kind !== "body") throw new Error("Expected a drilled solid");
  expect(drilled.volumeMm3).toBeCloseTo(6000 - 120 * Math.PI, 6);

  const drawn = opened.take("drawn");
  const topology = drawn.status === "ready" && drawn.bodies[1]?.parts?.topology;
  if (!topology) throw new Error("The cut was not drawn");
  expect(topology.faces.flatMap(({ names }) => names)).toEqual(expect.arrayContaining(beforeNames));
  const wall = topology.faces.findIndex(({ names }) => names.includes("s_drill/side/rim"));
  expect(referenceTo([topology], "face", { body: 0, index: wall })).toEqual({ kind: "face", face: "s_drill/side/rim" });
  const rim = topology.edges.findIndex(({ faces }) => faces.includes(wall));
  expect(rim).toBeGreaterThanOrEqual(0);
  expect(referenceTo([topology], "edge", { body: 0, index: rim })?.kind).toBe("edge");
  opened.side.receive({ type: "close" });
});

test("dropping the shown import releases both of the builder's bodies", async () => {
  const files = new Map([[assemblyDigest, await fixture("assembly").bytes()]]);
  const engine = new OtherEngine();
  const builder = new Builder(engine, STEP_TYPES, { files });
  const built = await builder.build(imported);
  if (!built?.ok) throw new Error("Expected both occurrences");
  builder.show(built.bodies);
  expect(engine.held).toBe(2);
  const removed = await builder.build(EMPTY_DESIGN);
  if (!removed?.ok) throw new Error("Expected a blank design");
  // The viewed bodies are still held until the new design is shown.
  expect(engine.held).toBe(2);
  builder.show(removed.bodies);
  expect(engine.held).toBe(0);
});

test("a missing attachment keeps only the saved drawing; removing the failed seed still allows edits and saves", async () => {
  const result = { design: digestOfDesign(imported), bodies: [{ id: "s_assembly/1", mesh: pyramid }] };
  const opened = worker();
  opened.side.receive({ type: "read", file: await saved({ design: imported, result }) });
  const before = await opened.shown();
  expect(before.failures.get(fixed.id)).toEqual({ reason: "attachment", problem: "missing" });
  expect(before.view?.bodies).toEqual(["s_assembly/1"]);
  expect(opened.take("drawn")).toEqual({ type: "drawn", status: "ready", bodies: result.bodies });
  expect(opened.measure("s_assembly/1")).toBeUndefined();
  expect(opened.run({ type: "step.remove", step: fixed.id })).toEqual({ ok: true, value: [] });
  const after = await opened.shown(2);
  expect(after.failures.size).toBe(0);
  expect(after.view?.bodies).toEqual([]);
  const packed = await readPackage(await opened.pack(), STEP_TYPES);
  expect(packed).toMatchObject({ status: "ready", design: EMPTY_DESIGN, isCurrent: true, result: { bodies: [] } });
  opened.side.receive({ type: "close" });
});

test("a hash-valid STEP attachment containing only a surface fails instead of producing a body", async () => {
  const digest = "3b9cfe6e949f4ab6b11716cc6d566a908d2077acfcfa5bc08fba18e5a677029c";
  const files = new Map([[digest, await fixture("open-surface").bytes()]]);
  const design = { ...imported, steps: [{ ...fixed, input: { file: digest } }] };
  const opened = worker();
  opened.side.receive({ type: "read", file: await saved({ design, files }) });
  const { failures, stopped, view } = await opened.shown();
  expect(failures.get(fixed.id)).toEqual({ reason: "attachment", problem: "no-solids" });
  expect(view).toBeUndefined();
  expect(stopped).toBeUndefined();
  opened.side.receive({ type: "close" });
});

test("a different solid under the expected attachment digest is refused before replay", async () => {
  const wrongBytes = await fixture("inch-block").bytes();
  const file = await forged({ "design.json": writeDesign(imported), [`${FILES}${assemblyDigest}`]: wrongBytes });
  expect(await readPackage(file, STEP_TYPES)).toEqual({ status: "damaged", at: `${FILES}${assemblyDigest}` });
});

test("commands can rename but cannot insert before, fabricate, move, disable, or replace the fixed import", async () => {
  const content: PackageContent = {
    design: imported,
    files: new Map([[assemblyDigest, await fixture("assembly").bytes()]]),
  };
  const opened = worker();
  opened.side.receive({ type: "read", file: await saved(content) });
  await opened.shown();
  const commands: readonly (readonly [SingleCommand, string])[] = [
    [{ type: "step.add", step: "import", name: "Another import", input: fixed.input }, "step"],
    [{ type: "step.move", step: fixed.id }, "step"],
    [{ type: "step.change", step: fixed.id, enabled: false }, "enabled"],
    [{ type: "step.change", step: fixed.id, input: fixed.input }, "input"],
    [
      {
        type: "step.add",
        step: "sketch",
        before: fixed.id,
        name: "Sketch",
        input: { plane: "xy", shape: "rectangle", x: "0 mm", y: "0 mm", width: "2 mm", height: "2 mm" },
      },
      "before",
    ],
  ];
  for (const [command, field] of commands)
    expect(opened.run(command)).toEqual({ ok: false, refusal: { code: "invalid", field } });
  expect(opened.run({ type: "step.change", step: fixed.id, name: "Fixed base" })).toEqual({ ok: true, value: [] });
  const after = await opened.shown(2);
  expect(after.state.design.steps).toEqual([{ ...fixed, name: "Fixed base" }]);
  opened.side.receive({ type: "close" });
});

test("a package cannot declare a misplaced, disabled or path-based import", () => {
  const other = { ...fixed, type: "plugin/new", id: "s_other" };
  const cases = [
    { steps: [other, fixed], field: "steps.1.type" },
    { steps: [{ ...fixed, enabled: false }], field: "steps.0.enabled" },
    { steps: [{ ...fixed, input: { file: "file:///assembly.step" } }], field: "steps.0.input.file" },
  ];
  for (const { steps, field } of cases) {
    expect(readDesign(writeDesign({ ...imported, steps }), STEP_TYPES)).toEqual({ status: "damaged", field });
  }
});
