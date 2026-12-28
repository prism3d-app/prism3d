import { beforeEach, expect, test } from "bun:test";
import { brokenDesign, mounted, repairTarget, repairTypes, workingDesign } from "../../build/__tests__/face-steps";
import { OtherEngine } from "../../build/__tests__/steps";
import { freshStorage } from "../../drafts/__tests__/fresh";
import { discardSaved, keepDraft } from "../../drafts/drafts";
import { readPackage } from "../../package/package";
import { DrawStore } from "../drawing";
import { OpenDesign } from "../open-design";
import { settled } from "../settled";
import { type FromWorker, WorkerSide } from "../worker-side";
import { LocalWorker } from "./workers";

beforeEach(freshStorage);

function built(opened: OpenDesign) {
  return new Promise<void>((resolve) => {
    const look = () => {
      if (opened.shown.isBuilding) return;
      stop();
      resolve();
    };
    const stop = opened.subscribe(look);
    look();
  });
}

async function open(design = brokenDesign) {
  const workers: LocalWorker[] = [];
  const opened = new OpenDesign("Bracket", design, { profile: "repair-maker" }, () => {
    const worker = new LocalWorker({ types: repairTypes, start: async () => new OtherEngine() });
    workers.push(worker);
    return worker;
  });
  await built(opened);
  return { opened, workers };
}

async function contents(opened: OpenDesign) {
  const file = await opened.pack();
  if (!file) throw new Error("Expected a packed design");
  const read = await readPackage(file, repairTypes);
  if (read.status !== "ready") throw new Error(read.status);
  return read;
}

const height = (points: Float32Array | undefined) => Math.max(...(points?.filter((_, at) => at % 3 === 2) ?? []));

test("preparing repair draws the changed inputs but leaves the last good drawing and packed output alone", async () => {
  const { opened } = await open(workingDesign);
  const last = opened.drawing.bodies;
  await opened.run({
    type: "group",
    commands: [
      { type: "step.change", step: "s_tube", input: { height: "15 mm" } },
      { type: "step.change", step: "s_mount", input: mounted().input },
    ],
  });
  await built(opened);
  await settled(opened);
  const before = await contents(opened);
  expect(before.isCurrent).toBe(false);
  expect(before.result?.bodies.map(({ id }) => id)).toEqual(["s_tube/1", "s_pad1/1"]);
  expect(height(before.result?.bodies[0]?.mesh.points)).toBe(10);
  expect(opened.shown.repair).toEqual(repairTarget);
  for (const packet of await Promise.all([opened.prepareFaceRepair(2), opened.prepareFaceRepair(2)])) {
    const drawing = new DrawStore();
    drawing.receive(packet);
    expect(drawing.status).toBe("ready");
    expect(drawing.bodies.map(({ id }) => String(id))).toEqual(["s_tube/1"]);
    expect(height(drawing.bodies[0]?.geometry.points)).toBe(15);
  }
  expect(opened.shown.view).toEqual({ number: 1, bodies: ["s_tube/1", "s_pad1/1"] });
  expect(opened.drawing.bodies).toBe(last);
  expect(height(last[0]?.geometry.points)).toBe(10);
  expect(await contents(opened)).toEqual(before);
  opened.close();
});

test("a worker accepts the picked face from the repair packet and publishes the rebuilt design", async () => {
  const { opened } = await open();
  expect(opened.shown.view).toBeUndefined();
  const packet = await opened.prepareFaceRepair(1);
  if (packet?.status !== "ready") throw new Error("Expected a repair drawing");
  const [body] = packet.bodies;
  if (!body) throw new Error("Expected the tube");
  const index = body.parts?.topology.faces.findIndex(({ names }) => names.includes("s_tube/start"));
  if (index === undefined || index < 0) throw new Error("Expected the bottom of the tube");
  expect(await opened.replaceFace(1, { body: body.id, index })).toEqual({ ok: true, value: [] });
  await built(opened);
  expect(opened.shown.view).toEqual({ number: 2, bodies: ["s_tube/1", "s_pad1/1"] });
  expect(opened.shown.state.design.steps[1]?.input).toEqual(workingDesign.steps[1]?.input);
  await settled(opened);
  opened.close();
});

test("a worker replacement cannot reuse a repair number from the previous worker", async () => {
  const { opened, workers } = await open();
  const pending = opened.prepareFaceRepair(1);
  workers[0]?.break();
  expect(await pending).toBeUndefined();
  expect(opened.shown.repair).toBeUndefined();
  opened.retry();
  await built(opened);
  expect(opened.shown).toMatchObject({ state: { number: 2 }, repair: repairTarget, canUndo: false });
  expect(await opened.prepareFaceRepair(1)).toBeUndefined();
  expect(await opened.replaceFace(1, { body: "s_tube/1", index: 0 })).toBeUndefined();
  expect(opened.shown.state.design).toEqual(brokenDesign);
  opened.close();
});

test("closing an open design drops pending repair work", async () => {
  const { opened } = await open();
  const pending = opened.prepareFaceRepair(1);
  opened.close();
  expect(await pending).toBeUndefined();
  expect(opened.shown.repair).toBeUndefined();
});

test("failure to copy the repair drawing answers that request without ending the worker", async () => {
  const heard: FromWorker[] = [];
  const faults: unknown[] = [];
  const ready = Promise.withResolvers<void>();
  const fault = new DOMException("Cannot copy repair geometry", "DataCloneError");
  const side = new WorkerSide({
    types: repairTypes,
    start: async () => new OtherEngine(),
    keep: keepDraft,
    discard: discardSaved,
    onFault: (error) => faults.push(error),
    send(message) {
      if (message.type === "face-repair-drawn" && message.drawing?.status === "ready") throw fault;
      heard.push(message);
      if (message.type === "shown" && message.shown.repair) ready.resolve();
    },
  });
  side.receive({ type: "open", design: brokenDesign });
  await ready.promise;
  side.receive({ type: "prepare-face-repair", id: 1, seen: 1 });
  expect(heard.at(-1)).toEqual({ type: "face-repair-drawn", id: 1, drawing: { type: "drawn", status: "unavailable" } });
  side.receive({ type: "replace-face", id: 2, seen: 0, part: { body: "s_tube/1", index: 0 } });
  expect(heard.at(-1)).toEqual({
    type: "answer",
    id: 2,
    outcome: { ok: false, refusal: { code: "changed", state: 1 } },
  });
  expect(faults).toEqual([fault]);
  side.receive({ type: "close" });
});
