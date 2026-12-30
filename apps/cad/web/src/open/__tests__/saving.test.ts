import { beforeEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import { OtherEngine, slotted, types } from "../../build/__tests__/steps";
import { freshStorage } from "../../drafts/__tests__/fresh";
import { type discardSaved, keepDraft, listDrafts, readDraft } from "../../drafts/drafts";
import { saved as fileOf } from "../../package/__tests__/fixtures";
import { readPackage } from "../../package/package";
import { OpenDesign } from "../open-design";
import type { Origin } from "../origin";
import { settled } from "../settled";
import { type Given, LocalWorker } from "./workers";

beforeEach(freshStorage);

const slot = (value: string) => ({ type: "parameter.change", parameter: "p_slot", value });
const revision = {
  projectId: "p1",
  projectTitle: "Weather station",
  fileId: "f1",
  revisionId: "r1",
  revision: 1,
  fileName: "Sensor case.cad",
};

async function open(given: Given = {}, origin: Origin = { profile: "maker" }, source: typeof slotted | Blob = slotted) {
  const workers: LocalWorker[] = [];
  const design = new OpenDesign("Bracket", source, origin, () => {
    const worker = new LocalWorker({ types, start: async () => new OtherEngine(), ...given });
    workers.push(worker);
    return worker;
  });
  await waitFor(() => expect(design.shown.isBuilding).toBe(false));
  return { design, workers };
}

async function packed(design: OpenDesign) {
  const file = await design.pack();
  if (!file) throw new Error("Expected a file");
  return file;
}

async function contents(file: Blob) {
  const read = await readPackage(file, types);
  if (read.status !== "ready") throw new Error(read.status);
  const value = read.design.parameters.find(({ id }) => id === "p_slot")?.value;
  return { value, isCurrent: read.isCurrent, bodies: read.result?.bodies.length };
}

test("a design is packed with the shapes of its newest state, also while they are built", async () => {
  const { design } = await open();
  expect(await contents(await packed(design))).toEqual({ value: "15 mm", isCurrent: true, bodies: 1 });
  void design.run(slot("20 mm"));
  expect(await contents(await packed(design))).toEqual({ value: "20 mm", isCurrent: true, bodies: 1 });
  await settled(design);
});

test("a pack waiting for its build is not rebound to an intervening edit", async () => {
  const engine = Promise.withResolvers<OtherEngine>();
  const design = new OpenDesign("Bracket", slotted, {}, () => new LocalWorker({ types, start: () => engine.promise }));
  try {
    expect(await design.opened).toBeUndefined();
    expect(design.shown.isBuilding).toBe(true);
    const first = packed(design);
    expect(await design.run(slot("20 mm"))).toEqual({ ok: true, value: [] });
    expect(await contents(await first)).toEqual({ value: "15 mm", isCurrent: false, bodies: undefined });
    const latest = packed(design);
    engine.resolve(new OtherEngine());
    expect(await contents(await latest)).toEqual({ value: "20 mm", isCurrent: true, bodies: 1 });
    design.setSaved(revision, await first);
    expect(design.isSaved).toBe(false);
  } finally {
    design.close();
  }
});

test("once it is saved it has its name and revision, and is no longer kept in the browser", async () => {
  const { design } = await open();
  await design.run(slot("20 mm"));
  const file = await packed(design);
  await settled(design);
  expect(await listDrafts("maker")).toHaveLength(1);
  expect(design.isSaved).toBe(false);
  design.setSaved(revision, file);
  expect([design.name, design.saved, design.isSaved]).toEqual(["Sensor case", revision, true]);
  await waitFor(() => expect(design.shown.kept).toBeUndefined());
  expect(await listDrafts("maker")).toEqual([]);
  design.undo();
  await waitFor(async () => expect(await listDrafts("maker")).toMatchObject([{ name: "Sensor case" }]));
  expect(design.isSaved).toBe(false);
});

test("what changed after it was packed is still not saved, and stays in the browser", async () => {
  const { design } = await open();
  const file = await packed(design);
  await design.run(slot("20 mm"));
  design.setSaved(revision, file);
  await settled(design);
  expect([design.isSaved, design.shown.kept]).toEqual([false, "kept"]);
  const [draft] = await listDrafts("maker");
  const found = draft && (await readDraft(draft.id, "maker"));
  expect(await contents(found?.file ?? new Blob())).toMatchObject({ value: "20 mm" });
  expect(draft?.saved).toEqual(revision);
});

test("a change that comes while the browser lets go of the design is kept", async () => {
  const letGo = Promise.withResolvers<void>();
  const discarding = Promise.withResolvers<void>();
  const discard: typeof discardSaved = async () => {
    discarding.resolve();
    await letGo.promise;
  };
  const { design } = await open({ discard });
  design.setSaved(revision, await packed(design));
  await discarding.promise;
  await design.run(slot("20 mm"));
  letGo.resolve();
  expect(await settled(design)).toBe(true);
  expect(design.shown.kept).toBe("kept");
  expect(await listDrafts("maker")).toMatchObject([{ name: "Sensor case" }]);
});

test("what another tab made of the same unsaved design stays when this one is saved", async () => {
  const first = await open();
  await first.design.run(slot("20 mm"));
  await settled(first.design);
  first.design.close();
  const [draft] = await listDrafts("maker");
  if (!draft) throw new Error("Expected a design");
  const second = await open({}, { profile: "maker", draft });
  await settled(second.design);
  const seen = (await listDrafts("maker"))[0]?.stamp;
  const file = await fileOf({ design: slotted });
  expect(await keepDraft({ ...draft, writer: "another tab", stamp: "theirs", seen }, file, "x")).toBe(draft.id);
  second.design.setSaved(revision, await packed(second.design));
  await waitFor(() => expect(second.design.shown.kept).toBeUndefined());
  expect(await listDrafts("maker")).toMatchObject([{ writer: "another tab" }]);
});

test("a design whose changes the browser could not keep is no longer at risk once it is saved", async () => {
  const full = () => Promise.reject(new DOMException("Full", "QuotaExceededError"));
  const { design } = await open({ keep: full, discard: full });
  await design.run(slot("20 mm"));
  await waitFor(() => expect(design.isAtRisk).toBe(true));
  design.setSaved(revision, await packed(design));
  await waitFor(() => expect(design.isAtRisk).toBe(false));
});

test("a worker that broke has no file to give, and the next one knows what is saved", async () => {
  const { design, workers } = await open();
  const never = design.pack();
  workers[0]?.break();
  expect([await never, await design.pack()]).toEqual([undefined, undefined]);
  design.retry();
  await waitFor(() => expect(design.shown.isBuilding).toBe(false));
  const file = await packed(design);
  design.setSaved(revision, file);
  workers[1]?.break();
  design.retry();
  await waitFor(() => expect(design.shown.isBuilding).toBe(false));
  expect(design.isSaved).toBe(true);
  // It is of a state that the worker before it had.
  design.setSaved(revision, file);
  expect(design.isSaved).toBe(false);
});

test("a design that is too large has no file", async () => {
  const note = "x".repeat(33 * 1024 * 1024);
  const large = { ...slotted, parameters: slotted.parameters.map((one) => ({ ...one, note })) };
  const { design } = await open({}, { profile: "maker" }, large);
  expect(await design.pack()).toBeUndefined();
});

test("only what was started here is the person's own, also when it goes on later", async () => {
  const { design } = await open({}, { profile: "maker" }, await fileOf({ design: slotted }));
  await design.run(slot("20 mm"));
  await settled(design);
  const [draft] = await listDrafts("maker");
  const again = await open({}, { profile: "maker", draft });
  const fromLibrary = await open({}, { saved: revision });
  const blank = await open();
  expect([design, again.design, fromLibrary.design, blank.design].map(({ isOwnDesign }) => isOwnDesign)).toEqual([
    false,
    false,
    false,
    true,
  ]);
  expect(fromLibrary.design.isSaved).toBe(true);
});

test("changes to a design from Library are kept as changes to its revision, also in another visit", async () => {
  const first = await open({}, { profile: "maker", saved: revision });
  expect(await listDrafts("maker")).toEqual([]);
  await first.design.run(slot("20 mm"));
  expect(await settled(first.design)).toBe(true);
  first.design.close();
  const [draft] = await listDrafts("maker");
  if (!draft) throw new Error("Expected its changes");
  expect(draft.saved).toEqual(revision);
  const found = await readDraft(draft.id, "maker");
  const second = await open({}, { profile: "maker", draft, saved: draft.saved }, found?.file);
  expect([second.design.saved, second.design.isSaved, second.design.isOwnDesign]).toEqual([revision, false, false]);
  const next = { ...revision, revisionId: "r2", revision: 2 };
  second.design.setSaved(next, await packed(second.design));
  expect([second.design.saved, second.design.isSaved]).toEqual([next, true]);
  await waitFor(async () => expect(await listDrafts("maker")).toEqual([]));
});
