import { afterEach, beforeEach, expect, jest, setSystemTime, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import { brokenDesign, repairTarget, repairTypes } from "../../build/__tests__/face-steps";
import { OtherEngine } from "../../build/__tests__/steps";
import { EMPTY_DESIGN } from "../../design/design";
import { Editing } from "../editing";
import { OpenDesign } from "../open-design";
import { FakeLibrary, revision } from "./library";
import { LocalWorker } from "./workers";

const { fetch: network, setInterval: every } = globalThis;
let library: FakeLibrary;
let open: Editing[];
/** What looks at the lock again and again. */
let look: () => void;

beforeEach(() => {
  library = new FakeLibrary();
  open = [];
  look = () => undefined;
  localStorage.clear();
  const leave = (url: string, init: RequestInit) => library.answer(url, init, "maker");
  const interval = (act: () => void, wait: number) => {
    // The test's own waiting uses short ones.
    if (wait < 1000) return every(act, wait);
    look = act;
    return every(() => undefined, 60_000);
  };
  Object.assign(globalThis, { fetch: leave, setInterval: interval });
});

afterEach(() => {
  for (const editing of open) editing.end();
  Object.assign(globalThis, { fetch: network, setInterval: every });
  setSystemTime();
});

async function edit(profile = "maker") {
  const editing = new Editing(library.runtime(profile));
  open.push(editing);
  const tell = jest.fn();
  await editing.follow(revision, tell);
  return { editing, tell };
}

const readsLock = "GET /api/projects/library/p1/files/f1/lock";
/** Library takes nothing but a UUID. */
const isSession = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const jordan = { by: "jordan", isSelf: false, name: "Jordan Lee" };

test("a design is locked for the session that opens it, and free again when that closes", async () => {
  const { editing } = await edit();
  expect(editing.readOnly).toBeUndefined();
  expect(library.holder).toEqual({ session: String(editing.session), by: "maker" });
  expect(isSession.test(String(editing.session))).toBe(true);
  editing.end();
  expect(library.holder).toBeUndefined();
});

test("while someone else has it, it says who, and closing it leaves their lock alone", async () => {
  library.jordanEdits();
  const { editing, tell } = await edit();
  expect(editing.readOnly).toEqual({ holder: jordan });
  expect(tell).toHaveBeenCalled();
  editing.touch();
  editing.end();
  expect(library.calls.filter((call) => /^(PUT|DELETE)/.test(call))).toHaveLength(1);
});

test("someone whose name is not known still has it", async () => {
  library.jordanEdits("theirs", "stranger");
  const { editing } = await edit();
  expect(editing.readOnly?.holder).toEqual({ by: "stranger", isSelf: false, name: undefined });
});

test("when they have finished it waits for the person, and says what is newer", async () => {
  library.jordanEdits();
  const { editing } = await edit();
  look();
  await waitFor(() => expect(library.calls.at(-1)).toBe(readsLock));
  expect(editing.readOnly?.finished).toBeUndefined();
  library.holder = undefined;
  library.revisions.push("r4");
  look();
  await waitFor(() => expect(editing.readOnly?.finished).toBeDefined());
  expect(editing.readOnly?.finished).toEqual({ newer: { ...revision, revisionId: "r4", revision: 4 } });
  expect(library.holder).toBeUndefined();
  await editing.start();
  expect(editing.readOnly).toBeUndefined();
  expect(library.holder).toMatchObject({ by: "maker" });
});

test("someone who is faster has it, and nothing newer is said to be so", async () => {
  library.jordanEdits();
  const { editing } = await edit();
  library.holder = undefined;
  look();
  await waitFor(() => expect(editing.readOnly?.finished).toEqual({ newer: undefined }));
  library.jordanEdits("another", "sam");
  look();
  await waitFor(() => expect(editing.readOnly).toEqual({ holder: { by: "sam", isSelf: false, name: "Sam" } }));
  library.holder = undefined;
  look();
  await waitFor(() => expect(editing.readOnly?.finished).toBeDefined());
  library.jordanEdits();
  await editing.start();
  expect(editing.readOnly).toEqual({ holder: jordan });
});

test("work keeps the lock, but not with a request for every change", async () => {
  const { editing } = await edit();
  const asked = () => library.calls.filter((call) => call.startsWith("PUT")).length;
  editing.touch();
  expect(asked()).toBe(1);
  setSystemTime(Date.now() + 6 * 60_000);
  editing.touch();
  await waitFor(() => expect(asked()).toBe(2));
});

test("a lock that ran out is taken again, or the design can only be read from then on", async () => {
  const { editing } = await edit();
  library.holder = undefined;
  setSystemTime(Date.now() + 31 * 60_000);
  editing.touch();
  await waitFor(() => expect(library.holder).toMatchObject({ by: "maker" }));
  library.jordanEdits();
  setSystemTime(Date.now() + 31 * 60_000);
  editing.touch();
  await waitFor(() => expect(editing.readOnly).toEqual({ holder: jordan }));
});

test("without an answer from Library the person can go on, and it asks again with the next change", async () => {
  library.isDown = true;
  const { editing } = await edit();
  expect(editing.readOnly).toBeUndefined();
  library.isDown = false;
  editing.touch();
  await waitFor(() => expect(library.holder).toMatchObject({ by: "maker" }));
});

test("losing touch with Library does not say that they have finished", async () => {
  library.jordanEdits();
  const { editing } = await edit();
  library.isDown = true;
  look();
  await waitFor(() => expect(library.calls.at(-1)).toBe(readsLock));
  expect(editing.readOnly).toEqual({ holder: jordan });
});

test("it does not say what is newest before Library does", async () => {
  library.jordanEdits();
  const { editing } = await edit();
  library.holder = undefined;
  library.hasNoFiles = true;
  look();
  await waitFor(() => expect(library.calls.at(-1)).toBe("GET /api/projects/library/p1/files"));
  await Bun.sleep(0);
  expect(editing.readOnly).toEqual({ holder: jordan });
  library.hasNoFiles = false;
  look();
  await waitFor(() => expect(editing.readOnly?.finished).toEqual({ newer: undefined }));
  library.isDown = true;
  await editing.start();
  expect(editing.readOnly).toBeUndefined();
});

test("another tab of the same person is another session, and says so", async () => {
  const first = await edit();
  const second = await edit();
  expect(second.editing.session).not.toBe(first.editing.session);
  expect(second.editing.readOnly).toEqual({ holder: { by: "maker", isSelf: true, name: undefined } });
});

test("a tab that crashed gets its own lock back", async () => {
  const { editing } = await edit();
  const session = String(editing.session);
  editing.end();
  library.holder = { session, by: "maker" };
  localStorage.setItem("prism3d-cad-lock:maker:f1", session);
  const again = await edit();
  expect([again.editing.session, again.editing.readOnly]).toEqual([session, undefined]);
});

test("a shared browser gets a Library lock without reading or leaving a remembered lock", async () => {
  const key = "prism3d-cad-lock:maker:f1";
  localStorage.setItem(key, "old-personal-session");
  const runtime = library.runtime();
  const before = runtime.session;
  if (!before) throw new Error("Missing test session");
  runtime.setSession({ epoch: 2, access: before.access });
  const shared = new Editing(runtime);
  open.push(shared);
  await shared.follow(revision, () => undefined);
  const session = String(shared.session);
  expect(library.holder).toEqual({ session, by: "maker" });
  expect(isSession.test(session)).toBe(true);
  expect(session).not.toBe("old-personal-session");
  shared.end();
  expect(localStorage.getItem(key)).toBe("old-personal-session");
});

test("a browser that keeps nothing still locks the design", async () => {
  const { localStorage: kept } = globalThis;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: undefined });
  const { editing } = await edit();
  expect(library.holder).toMatchObject({ by: "maker" });
  editing.end();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: kept });
});

test("a page that goes away lets go, and takes it again when the browser brings it back", async () => {
  await edit();
  window.dispatchEvent(new Event("pagehide"));
  expect(library.holder).toBeUndefined();
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  await waitFor(() => expect(library.holder).toMatchObject({ by: "maker" }));
});

test("a design that closes while it asks does not keep the lock", async () => {
  const editing = new Editing(library.runtime());
  const asking = editing.follow(revision, () => undefined);
  await waitFor(() => expect(library.calls).toHaveLength(1));
  editing.end();
  await asking;
  expect(library.holder).toBeUndefined();
  const early = new Editing(library.runtime());
  const starting = early.follow(revision, () => undefined);
  early.end();
  await starting;
  expect([early.session, library.holder]).toEqual([undefined, undefined]);
});

test("an open design takes the lock once it is in Library, and cannot change while someone else has it", async () => {
  const editing = new Editing(library.runtime());
  const design = new OpenDesign("Sensor case", EMPTY_DESIGN, { editing }, () => new LocalWorker());
  await design.opened;
  expect(library.calls).toEqual([]);
  const add = { type: "parameter.add", name: "wall", kind: "length", value: "2 mm" };
  expect((await design.run(add))?.ok).toBe(true);
  design.setSaved(revision, new Blob());
  await waitFor(() => expect(library.holder).toMatchObject({ by: "maker" }));
  library.jordanEdits();
  setSystemTime(Date.now() + 31 * 60_000);
  await design.run({ ...add, name: "lid" });
  await waitFor(() => expect(design.editing?.readOnly).toBeDefined());
  expect(await design.run({ ...add, name: "base" })).toBeUndefined();
  const { number } = design.shown.state;
  design.undo();
  await design.pack();
  expect(design.shown.state.number).toBe(number);
  design.close();
  expect(library.holder).toMatchObject({ by: "jordan" });
});

test("losing the edit lock hides face repair and prevents both drawing and replacement", async () => {
  const editing = new Editing(library.runtime());
  const design = new OpenDesign(
    "Sensor case",
    brokenDesign,
    { saved: revision, editing },
    () => new LocalWorker({ types: repairTypes, start: async () => new OtherEngine() }),
  );
  await waitFor(() => expect(library.holder).toMatchObject({ by: "maker" }));
  await waitFor(() => expect(design.shown.repair).toEqual(repairTarget));
  library.jordanEdits();
  setSystemTime(Date.now() + 31 * 60_000);
  editing.touch();
  await waitFor(() => expect(editing.readOnly?.holder.by).toBe("jordan"));
  expect(design.shown.repair).toBeUndefined();
  expect(await design.prepareFaceRepair(1)).toBeUndefined();
  expect(await design.replaceFace(1, { body: "s_tube/1", index: 0 })).toBeUndefined();
  expect(design.shown.state).toEqual({ number: 1, design: brokenDesign });
  design.close();
});
