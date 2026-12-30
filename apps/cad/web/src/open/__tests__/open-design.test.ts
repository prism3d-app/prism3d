import { expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import { OtherEngine, slotted, types } from "../../build/__tests__/steps";
import { type Design, EMPTY_DESIGN } from "../../design/design";
import { discardSaved, keepDraft } from "../../drafts/drafts";
import { EngineFailure } from "../../engine/engine";
import { digestOfDesign, encode, forged, pyramid } from "../../package/__tests__/fixtures";
import { type PackageContent, writePackage } from "../../package/package";
import { OpenDesign } from "../open-design";
import { type FromWorker, WorkerSide } from "../worker-side";
import { type Given, LocalWorker } from "./workers";

const withEngine: Given = { types, start: async () => new OtherEngine() };
const slot = (value: string) => ({ type: "parameter.change", parameter: "p_slot", value });

function open({ design = slotted, given = withEngine }: { design?: Design | Blob; given?: Given } = {}) {
  const workers: LocalWorker[] = [];
  const opened = new OpenDesign("Bracket", design, undefined, () => {
    const worker = new LocalWorker(given);
    workers.push(worker);
    return worker;
  });
  const built = () => waitFor(() => expect(opened.shown.isBuilding).toBe(false));
  return { opened, workers, built };
}

test("a design is building from the start, and then shows its bodies without their shapes", async () => {
  const { opened, built } = open();
  expect(opened.shown).toMatchObject({ isBuilding: true, state: { design: slotted } });
  await built();
  expect(opened.shown.view).toEqual({ number: 1, bodies: ["s_plate/1"] });
});

test("a change is answered, can be undone and can be done again", async () => {
  const { opened, built } = open();
  await built();
  expect(await opened.run(slot("20 mm"))).toMatchObject({ ok: true });
  await waitFor(() => expect(opened.shown).toMatchObject({ canUndo: true, isBuilding: false }));
  opened.undo();
  await waitFor(() => expect(opened.shown).toMatchObject({ canUndo: false, canRedo: true }));
  expect(opened.shown.state.design).toEqual(slotted);
  opened.redo();
  await waitFor(() => expect(opened.shown).toMatchObject({ canUndo: true, canRedo: false }));
});

test("a refused change says why and leaves the design as it was", async () => {
  const { opened, built } = open();
  await built();
  const answers = await Promise.all([opened.run(slot("wide")), opened.run({ type: "nothing" })]);
  expect(answers.map((answer) => answer?.ok)).toEqual([false, false]);
  expect(opened.shown.state.design).toEqual(slotted);
});

test("the engine is started again after it ran out of memory", async () => {
  let starts = 0;
  const start = async () => {
    starts += 1;
    if (starts === 1) throw new EngineFailure("memory");
    return new OtherEngine();
  };
  const { opened, workers } = open({ given: { types, start } });
  await waitFor(() => expect(opened.shown.stopped).toBe("memory"));
  opened.retry();
  await waitFor(() => expect(opened.shown.view?.bodies).toHaveLength(1));
  expect(opened.shown.stopped).toBeUndefined();
  expect(workers).toHaveLength(1);
});

test("a broken worker is replaced by one that opens the design as it was", async () => {
  const { opened, workers, built } = open();
  await built();
  await opened.run(slot("20 mm"));
  const latest = opened.shown.state.design;
  const unanswered = opened.run(slot("25 mm"));
  workers[0]?.break();
  expect(await unanswered).toBeUndefined();
  expect(opened.shown).toMatchObject({ stopped: "fault", isBuilding: false });
  expect(await opened.run(slot("30 mm"))).toBeUndefined();
  workers[0]?.break();
  opened.retry();
  await built();
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true, false]);
  expect(opened.shown).toMatchObject({ canUndo: false, stopped: undefined, state: { design: latest } });
});

test("closing ends the worker, and nothing is heard from it again", async () => {
  const { opened, workers } = open({ design: EMPTY_DESIGN });
  let told = 0;
  opened.subscribe(() => {
    told += 1;
  });
  const unanswered = opened.run({ type: "nothing" });
  opened.close();
  expect(await unanswered).toBeUndefined();
  opened.retry();
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true]);
  expect(told).toBe(0);
});

test("a listener that left is not called", async () => {
  const { opened, built } = open();
  let told = 0;
  opened.subscribe(() => {
    told += 1;
  })();
  await built();
  expect(told).toBe(0);
});

test("a message before a design is opened is a fault", () => {
  const given = {
    types,
    start: async () => new OtherEngine(),
    keep: keepDraft,
    discard: discardSaved,
    send: () => undefined,
    onFault: () => undefined,
  };
  expect(() => new WorkerSide(given).receive({ type: "undo", id: 1 })).toThrow("before a design was opened");
});

test("a serialization fault answers the pack for its captured state without a file", async () => {
  const messages: FromWorker[] = [];
  const faults: unknown[] = [];
  const fault = new Error("Design serialization failed");
  const design = {
    ...EMPTY_DESIGN,
    get units(): Design["units"] {
      throw fault;
    },
  };
  const side = new WorkerSide({
    ...withEngine,
    types,
    start: async () => new OtherEngine(),
    keep: keepDraft,
    discard: discardSaved,
    onFault: (error) => faults.push(error),
    send: (message) => messages.push(message),
  });
  side.receive({ type: "open", design, number: 7 });
  side.receive({ type: "pause" });
  side.receive({ type: "pack", id: 1 });
  await waitFor(() => expect(messages.at(-1)).toEqual({ type: "packed", id: 1, number: 7, file: undefined }));
  expect(faults).toEqual([fault]);
  side.receive({ type: "close" });
});

/** A design saved with the pyramid as its last result. */
async function saved(design: Design, of = design) {
  const result = { design: digestOfDesign(of), bodies: [{ id: "s_plate/1", mesh: pyramid }] };
  const file = await writePackage({ design, result } satisfies PackageContent);
  if (!file) throw new Error("Too large");
  return file;
}

const newerStep = (design: Design): Design => ({
  ...design,
  steps: design.steps.map((step) => (step.id === "s_slot" ? { ...step, version: 9 } : step)),
});

test("a file opens with its saved result in view, and is then built", async () => {
  const { opened, built } = open({ design: await saved(slotted) });
  expect(await opened.opened).toBeUndefined();
  expect(opened.shown).toMatchObject({ isBuilding: true, view: { number: 1 }, state: { design: slotted } });
  await built();
  expect(opened.shown.view).toEqual({ number: 1, bodies: ["s_plate/1"] });
  expect(await opened.run(slot("20 mm"))).toMatchObject({ ok: true });
});

test.each([true, false])("a failed retry retains the last drawing and its metadata (file: %s)", async (file) => {
  let starts = 0;
  const start = async () => {
    if (++starts === 2) throw new EngineFailure("memory");
    return new OtherEngine();
  };
  const { opened, workers, built } = open({ design: file ? await saved(slotted) : slotted, given: { types, start } });
  await opened.opened;
  await built();
  const last = opened.drawing.bodies;
  expect(last[0]?.geometry.points.length).not.toBe(pyramid.points.length);
  workers[0]?.break();
  opened.retry();
  await waitFor(() => expect(opened.shown.stopped).toBe("memory"));
  expect(opened.drawing.bodies).toBe(last);
  expect(opened.shown.view).toEqual({ number: 0, bodies: ["s_plate/1"] });
  opened.close();
});

test("a drawing copy failure still opens the file and publishes the next good model", async () => {
  const messages: FromWorker[] = [];
  const faults: unknown[] = [];
  const failure = new Error("Cannot copy draw buffers");
  let delivered = 0;
  const side = new WorkerSide({
    ...withEngine,
    types,
    start: async () => new OtherEngine(),
    keep: keepDraft,
    discard: discardSaved,
    onFault: (error) => faults.push(error),
    send(message) {
      if (message.type === "drawn" && message.status === "ready" && ++delivered === 1) throw failure;
      messages.push(message);
    },
  });
  side.receive({ type: "read", file: await saved(slotted) });
  await waitFor(() => expect(messages.some((value) => value.type === "shown" && !value.shown.isBuilding)).toBe(true));
  expect(faults).toEqual([failure]);
  expect(messages.filter((value) => value.type === "refused")).toEqual([]);
  expect(messages.filter((value) => value.type === "drawn")).toMatchObject([
    { status: "unavailable" },
    { status: "ready", bodies: [{ id: "s_plate/1", mesh: { points: expect.any(Float32Array) } }] },
  ]);
  side.receive({ type: "close" });
});

test("a design with a step this version cannot run can only be viewed, and starts no engine", async () => {
  let starts = 0;
  const start = async () => {
    starts += 1;
    return new OtherEngine();
  };
  const design = newerStep(slotted);
  const { opened } = open({ design: await saved(design, slotted), given: { types, start } });
  expect(await opened.opened).toBeUndefined();
  expect(opened.shown).toMatchObject({
    isBuilding: false,
    unavailable: ["s_slot"],
    view: { number: 0, bodies: ["s_plate/1"] },
    state: { design },
  });
  expect(await opened.run(slot("20 mm"))).toMatchObject({ ok: false });
  expect(starts).toBe(0);
});

test("a file in a newer format shows its last result, also after its worker broke", async () => {
  const file = await forged({ "design.json": JSON.stringify({ format: "prism3d.design", version: 2 }) });
  const { opened, workers } = open({ design: file });
  expect(await opened.opened).toBeUndefined();
  expect(opened.shown).toMatchObject({ unavailable: [], isBuilding: false, view: undefined });
  workers[0]?.break();
  expect(opened.shown.stopped).toBe("fault");
  opened.retry();
  await waitFor(() => expect(opened.shown).toMatchObject({ unavailable: [], isBuilding: false }));
  expect(opened.shown.stopped).toBeUndefined();
});

test.each([
  ["damaged", () => new Blob([encode("not a package")])],
  ["damaged", () => forged({ "design.json": JSON.stringify({ format: "prism3d.design", version: 1 }) })],
  ["not-a-design", () => forged({ "3D/3dmodel.model": "<model/>" })],
] as const)("a file that is %s is refused and its worker ends", async (reason, file) => {
  const { opened, workers } = open({ design: await file() });
  expect(await opened.opened).toBe(reason);
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true]);
});

test("a fault while reading is not blamed on the file", async () => {
  const faults: unknown[] = [];
  const said: unknown[] = [];
  const side = new WorkerSide({
    types,
    start: async () => new OtherEngine(),
    keep: keepDraft,
    discard: discardSaved,
    send: (message) => said.push(message),
    onFault: (error) => faults.push(error),
  });
  const file = await saved(slotted);
  const fault = new Error("Broken");
  Object.defineProperty(file, "size", {
    get() {
      throw fault;
    },
  });
  side.receive({ type: "read", file });
  await waitFor(() => expect(said).toEqual([{ type: "refused", reason: "failed" }]));
  expect(faults).toEqual([fault]);
});

test("a worker that cannot load refuses the file", async () => {
  const { opened, workers } = open({ design: new Blob([]) });
  workers[0]?.break();
  expect(await opened.opened).toBe("failed");
});
