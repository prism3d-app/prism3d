import { expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import { OtherEngine, slotted, types } from "../../build/__tests__/steps";
import { type Design, EMPTY_DESIGN } from "../../design/design";
import { EngineFailure } from "../../engine/engine";
import { OpenDesign } from "../open-design";
import { WorkerSide } from "../worker-side";
import { type Given, LocalWorker } from "./workers";

const withEngine: Given = { types, start: async () => new OtherEngine() };
const slot = (value: string) => ({ type: "parameter.change", parameter: "p_slot", value });

function open({ design = slotted, given = withEngine }: { design?: Design; given?: Given } = {}) {
  const workers: LocalWorker[] = [];
  const opened = new OpenDesign("Bracket", design, () => {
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
  const given = { types, start: async () => new OtherEngine(), send: () => undefined, onFault: () => undefined };
  expect(() => new WorkerSide(given).receive({ type: "undo" })).toThrow("before a design was opened");
});
