import { beforeEach, expect, test } from "bun:test";
import { digestOf } from "@prism3d/shared/cad/result";
import { waitFor } from "@testing-library/dom";
import { OtherEngine, slotted, types } from "../../build/__tests__/steps";
import type { Design } from "../../design/design";
import { freshStorage } from "../../drafts/__tests__/fresh";
import { keepDraft, listDrafts, readDraft } from "../../drafts/drafts";
import { digestOfDesign, font, pyramid, saved } from "../../package/__tests__/fixtures";
import { readPackage } from "../../package/package";
import { OpenDesign } from "../open-design";
import type { Origin } from "../origin";
import { settled } from "../settled";
import { type Given, LocalWorker } from "./workers";

beforeEach(freshStorage);

const slot = (value: string) => ({ type: "parameter.change", parameter: "p_slot", value });
const slotOf = (design: Design) => design.parameters.find(({ id }) => id === "p_slot")?.value;

function open(design: Design | Blob = slotted, given: Given = {}, origin: Origin = { profile: "maker" }) {
  const workers: LocalWorker[] = [];
  const opened = new OpenDesign("Bracket", design, origin, () => {
    const worker = new LocalWorker({ types, start: async () => new OtherEngine(), ...given });
    workers.push(worker);
    return worker;
  });
  const built = () => waitFor(() => expect(opened.shown.isBuilding).toBe(false));
  const kept = () => waitFor(() => expect(opened.shown).toMatchObject({ kept: "kept", isBuilding: false }));
  return { opened, workers, built, kept };
}

/** What the browser has of the only design in it. */
async function inBrowser() {
  const [draft, ...others] = await listDrafts("maker");
  if (!draft || others.length) throw new Error("Expected one design");
  const found = await readDraft(draft.id, "maker");
  if (!found) throw new Error("Expected its file");
  const read = await readPackage(found.file, types);
  if (read.status !== "ready") throw new Error(read.status);
  return { ...found, read };
}

test("a design that was not changed leaves nothing in the browser", async () => {
  const { opened, built } = open();
  await built();
  expect(opened.shown.kept).toBeUndefined();
  opened.close();
  expect(await listDrafts("maker")).toEqual([]);
});

test("a change is kept with its shapes, and so are undo and redo", async () => {
  const { opened, built, kept } = open();
  await built();
  await opened.run(slot("20 mm"));
  await kept();
  const { draft, read } = await inBrowser();
  expect([draft.name, slotOf(read.design), read.isCurrent]).toEqual(["Bracket", "20 mm", true]);
  expect(read.result?.bodies.map(({ id }) => id)).toEqual(["s_plate/1"]);
  opened.undo();
  await waitFor(async () => expect(slotOf((await inBrowser()).read.design)).toBe("15 mm"));
  opened.redo();
  await waitFor(async () => expect(slotOf((await inBrowser()).read.design)).toBe("20 mm"));
});

test("a design whose newest step fails keeps the last shapes that worked", async () => {
  const start = async () =>
    new OtherEngine(() => {
      if (starts++ > 1) throw new Error("Broken");
    });
  let starts = 0;
  const { opened, built, kept } = open(slotted, { start });
  await built();
  await opened.run(slot("20 mm"));
  await kept();
  const { read } = await inBrowser();
  expect([slotOf(read.design), read.isCurrent, read.result?.bodies.length]).toEqual(["20 mm", false, 1]);
});

test("closing right after a change still keeps it, and then the worker ends", async () => {
  const { opened, workers, built } = open();
  await built();
  void opened.run(slot("20 mm"));
  opened.close();
  opened.close();
  expect(workers[0]?.isEnded).toBe(false);
  await waitFor(() => expect(workers[0]?.isEnded).toBe(true));
  expect(slotOf((await inBrowser()).read.design)).toBe("20 mm");
});

test("a closed design whose worker breaks ends at once", async () => {
  const { opened, workers, built } = open();
  await built();
  void opened.run(slot("20 mm"));
  opened.close();
  workers[0]?.break();
  expect(workers[0]?.isEnded).toBe(true);
});

test("an unsaved design goes on where it was, with the files that came with it", async () => {
  const files = new Map([[digestOf(font), font]]);
  const first = open(await saved({ design: slotted, files }));
  await first.built();
  await first.opened.run(slot("20 mm"));
  await first.kept();
  first.opened.close();
  const { file, draft } = await inBrowser();
  const second = open(file, {}, { profile: "maker", draft });
  await second.built();
  expect(slotOf(second.opened.shown.state.design)).toBe("20 mm");
  expect(second.opened.isFromDevice).toBe(false);
  await second.opened.run(slot("25 mm"));
  await second.kept();
  const { read } = await inBrowser();
  expect([slotOf(read.design), [...read.files.values()]]).toEqual(["25 mm", [font]]);
});

test("a saved result stays with a changed design that cannot be built", async () => {
  const result = { design: digestOfDesign(slotted), bodies: [{ id: "s_plate/1", mesh: pyramid }] };
  const start = () => Promise.reject(new Error("No engine"));
  const { opened, built, kept } = open(await saved({ design: slotted, result }), { start });
  await built();
  await opened.run(slot("20 mm"));
  await kept();
  const { read } = await inBrowser();
  expect([read.isCurrent, read.result?.bodies]).toEqual([false, result.bodies]);
});

const refuses: typeof keepDraft = () => Promise.reject(new DOMException("Full", "QuotaExceededError"));
const asksBeforeLeaving = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

test("the tab asks before it closes only while the browser does not have the changes", async () => {
  let keep = refuses;
  const { opened, built, kept } = open(slotted, { keep: (...given) => keep(...given) });
  await built();
  expect(asksBeforeLeaving()).toBe(false);
  await opened.run(slot("20 mm"));
  await waitFor(() => expect(opened.isAtRisk).toBe(true));
  expect(asksBeforeLeaving()).toBe(true);
  const slowly = Promise.withResolvers<undefined>();
  keep = (...given) => slowly.promise.then(() => keepDraft(...given));
  await opened.run(slot("25 mm"));
  // While it is tried again, the changes are still only in this tab.
  expect([opened.isAtRisk, asksBeforeLeaving(), await settled(opened)]).toEqual([true, true, false]);
  slowly.resolve(undefined);
  await kept();
  expect([asksBeforeLeaving(), await settled(opened)]).toEqual([false, true]);
  keep = refuses;
  await opened.run(slot("20 mm"));
  await waitFor(() => expect(opened.isAtRisk).toBe(true));
  opened.close();
  expect(asksBeforeLeaving()).toBe(false);
});

test("the tab asks from the moment something changes until it is kept", async () => {
  const { opened, workers, built } = open();
  await built();
  const changes = [() => void opened.run(slot("20 mm")), () => opened.undo(), () => opened.redo()];
  for (const change of changes) {
    const earlier = { type: "shown", shown: opened.shown };
    change();
    // What the worker had already sent says nothing of this change.
    workers[0]?.dispatchEvent(new MessageEvent("message", { data: earlier }));
    expect([asksBeforeLeaving(), opened.isAtRisk]).toEqual([true, false]);
    expect(await settled(opened)).toBe(true);
    expect(asksBeforeLeaving()).toBe(false);
  }
  const refused = opened.run(slot("nonsense"));
  expect([await settled(opened), asksBeforeLeaving(), (await refused)?.ok]).toEqual([true, false, false]);
});

test("the last good shapes are written with a change before its own are built", async () => {
  const written: Blob[] = [];
  const keep: typeof keepDraft = (draft, file, otherwise) => {
    written.push(file);
    return keepDraft(draft, file, otherwise);
  };
  const { opened, built, kept } = open(slotted, { keep });
  await built();
  await opened.run(slot("20 mm"));
  await kept();
  const read = await readPackage(written[0] ?? new Blob(), types);
  if (read.status !== "ready") throw new Error(read.status);
  expect([slotOf(read.design), read.isCurrent, read.result?.bodies.length]).toEqual(["20 mm", false, 1]);
});

test("a new worker goes on with the copy that was made when another tab changed the design too", async () => {
  const { opened, workers, built, kept } = open();
  await built();
  await opened.run(slot("20 mm"));
  await kept();
  const { draft, file } = await inBrowser();
  await keepDraft({ ...draft, writer: "another tab", stamp: "theirs", seen: draft.stamp }, file, "x");
  await opened.run(slot("25 mm"));
  await kept();
  workers[0]?.break();
  opened.retry();
  await kept();
  const all = await listDrafts("maker");
  expect(all.map(({ writer }) => writer === "another tab").toSorted()).toEqual([false, true]);
});

test("a design that is too large to keep is only in the tab", async () => {
  const note = "x".repeat(33 * 1024 * 1024);
  const large = { ...slotted, parameters: slotted.parameters.map((one) => ({ ...one, note })) };
  const { opened, built } = open(large);
  await built();
  await opened.run(slot("20 mm"));
  await waitFor(() => expect(opened.isAtRisk).toBe(true));
  opened.close();
});

test("a worker that breaks while it writes is replaced by one that keeps the change", async () => {
  const never: typeof keepDraft = () => new Promise(() => undefined);
  let keep = never;
  const { opened, workers, built, kept } = open(await saved({ design: slotted }), {
    keep: (...given) => keep(...given),
  });
  await built();
  await opened.run(slot("20 mm"));
  await waitFor(() => expect(opened.shown.kept).toBe("writing"));
  workers[0]?.break();
  expect(opened.isAtRisk).toBe(true);
  keep = keepDraft;
  opened.retry();
  await kept();
  expect(slotOf((await inBrowser()).read.design)).toBe("20 mm");
});

test("without a profile nothing is kept", async () => {
  const { opened, built } = open(slotted, {}, {});
  await built();
  await opened.run(slot("20 mm"));
  await built();
  expect(opened.shown.kept).toBeUndefined();
  expect(await listDrafts("maker")).toEqual([]);
});
