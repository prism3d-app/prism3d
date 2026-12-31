import { expect, test } from "bun:test";
import { EditorDocument } from "../editor-document";
import { type IntakeSource, PartSources } from "../part-sources";

function setup() {
  const document = new EditorDocument(
    () => true,
    () => {},
  );
  document.open([{ number: 1, name: null }]);
  const load = Promise.withResolvers<void>();
  const requests: IntakeSource[] = [];
  const discarded: number[] = [];
  const controller = new AbortController();
  const sources = new PartSources(
    document,
    controller.signal,
    async (input) => {
      requests.push(input);
      await load.promise;
      return { status: "ready", parts: [{ source: input.id, plate: 1, index: 0 }], warnings: [], notes: [] };
    },
    (id) => discarded.push(id),
    () => {},
  );
  return { document, load, requests, discarded, sources };
}

test("a canceled in-flight part read cannot make an undo step", async () => {
  const { document, load, requests, discarded, sources } = setup();
  const action = new AbortController();
  const pending = sources.stage("plate1", new File(["fixture"], "Part.stl"), action.signal);
  await Promise.resolve();
  action.abort();
  load.resolve();
  expect(await pending).toEqual({ status: "discarded" });
  expect(requests.map(({ id }) => id)).toEqual([1]);
  expect(discarded).toEqual([1]);
  expect(document.command({ type: "undo" })).toBe(false);
  expect(sources.snapshot(document.snapshot())).toEqual([]);
});

test("acceptance is one edit, and reopen replays only sources in the captured membership", async () => {
  const { document, load, requests, discarded, sources } = setup();
  const action = new AbortController();
  load.resolve();
  const file = new File(["fixture"], "Part.stl");
  const staged = await sources.stage("plate1", file, action.signal);
  if (!staged.accept) throw new Error(staged.status);
  expect(staged.accept()).toBe(true);
  expect(staged.accept()).toBe(false);
  action.abort();
  const saved = sources.snapshot(document.snapshot());
  expect(saved.map(({ id, file: stored }) => [id, stored])).toEqual([[1, file]]);
  expect(discarded).toEqual([]);

  expect(document.command({ type: "undo" })).toBe(true);
  expect(sources.snapshot(document.snapshot())).toEqual([]);
  expect(document.command({ type: "redo" })).toBe(true);
  expect(sources.snapshot(document.snapshot())).toEqual(saved);
  const replay = setup();
  replay.load.resolve();
  expect(await replay.sources.restore(saved)).toBe("ready");
  expect(replay.requests).toEqual(requests);
});

test("a stage that cannot be committed releases its source without making a history entry", async () => {
  const { document, discarded } = setup();
  // A protocol bug or duplicate does not leave a partial command or consume retained document state.
  const sources = new PartSources(
    document,
    new AbortController().signal,
    async (input) => {
      const part = { source: input.id, plate: 1, index: 0 };
      return { status: "ready", parts: [part, part], warnings: [], notes: [] };
    },
    (id) => discarded.push(id),
    () => {},
  );
  const staged = await sources.stage("plate1", new File(["fixture"], "Part.stl"), new AbortController().signal);
  if (!staged.accept) throw new Error(staged.status);
  expect(staged.accept()).toBe(false);
  expect(discarded).toEqual([1]);
  expect(document.command({ type: "undo" })).toBe(false);
  expect(sources.snapshot(document.snapshot())).toEqual([]);
});

test("a snapshot orders its sources by worker ID even if imports were confirmed out of order", async () => {
  const { document, load, sources } = setup();
  expect(document.command({ type: "insert-plate", index: 1 })).toBe(true);
  load.resolve();
  const cancel = new AbortController().signal;
  const first = await sources.stage("plate1", new File(["first"], "First.stl"), cancel);
  const second = await sources.stage("plate2", new File(["second"], "Second.stl"), cancel);
  if (!first.accept || !second.accept) throw new Error("Sources did not stage");
  expect(second.accept()).toBe(true);
  expect(first.accept()).toBe(true);
  expect(sources.snapshot(document.snapshot()).map(({ id }) => id)).toEqual([1, 2]);
});
