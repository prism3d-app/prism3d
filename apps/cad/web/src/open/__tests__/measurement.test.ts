import { expect, spyOn, test } from "bun:test";
import { isRecord } from "@prism3d/shared/cad/shape";
import { waitFor } from "@testing-library/dom";
import { OtherEngine, raised, sketched, types } from "../../build/__tests__/steps";
import type { ViewPart } from "../../build/measurement";
import { EMPTY_DESIGN } from "../../design/design";
import type { Body, Point } from "../../engine/engine";
import { Editing } from "../editing";
import { OpenDesign } from "../open-design";
import type { Origin } from "../origin";
import { FakeLibrary, revision } from "./library";
import { LocalWorker } from "./workers";

const model = {
  ...EMPTY_DESIGN,
  steps: [
    sketched("s_left", "0 mm", "10 mm"),
    raised("s_first", "s_left", "5 mm"),
    sketched("s_right", "30 mm", "15 mm"),
    raised("s_second", "s_right", "5 mm"),
  ],
};

const local = (engine = new OtherEngine()) => new LocalWorker({ types, start: async () => engine });

async function open(worker = local(), origin?: Origin) {
  const design = new OpenDesign("Two blocks", model, origin, () => worker);
  await waitFor(() => expect(design.shown.view).toEqual({ number: 1, bodies: ["s_first/1", "s_second/1"] }));
  return { design, worker };
}

function pick(design: OpenDesign, body: string, kind: "face" | "edge" | "corner", at: Point): ViewPart {
  const topology = design.drawing.selection.models.find(({ id }) => id === body)?.parts?.topology;
  const groups = { face: "faces", edge: "edges", corner: "corners" } as const;
  const parts = topology?.[groups[kind]];
  const index = parts?.findIndex(({ centre }) => centre.every((value, axis) => value === at[axis]));
  if (index === undefined || index < 0) throw new Error("Missing part");
  return { body, kind, index };
}

const leftFront = (design: OpenDesign) => pick(design, "s_first/1", "edge", [5, 0, 5]);
const rightFront = (design: OpenDesign) => pick(design, "s_second/1", "edge", [37.5, 0, 5]);

test("body properties and flat-face readings travel through the same read-only worker query", async () => {
  const { design } = await open();
  try {
    const before = design.shown;
    const size = await design.measure(1, [{ body: "s_first/1", kind: "body", index: 0 }]);
    if (size?.kind !== "body") throw new Error("Missing body measurement");
    expect(size.sizeMm[0]).toBeCloseTo(10, 6);
    expect(size.sizeMm[1]).toBeCloseTo(20, 6);
    expect(size.sizeMm[2]).toBeCloseTo(5, 6);
    expect(size.volumeMm3).toBeCloseTo(1000, 6);
    const top = pick(design, "s_first/1", "face", [5, 10, 5]);
    const front = pick(design, "s_first/1", "face", [5, 0, 2.5]);
    const area = await design.measure(1, [top]);
    if (area?.kind !== "face") throw new Error("Missing face measurement");
    expect(area.areaMm2).toBeCloseTo(200, 6);
    expect(area.radiusMm).toBeUndefined();
    expect(await design.measure(1, [top, front])).toEqual({ kind: "distance", degrees: 90, mm: 0 });
    expect(design.shown).toBe(before);
  } finally {
    design.close();
  }
});

test("the worker measures between parts on different bodies and does not reuse one body's handle for both", async () => {
  const { design } = await open();
  const first = pick(design, "s_first/1", "corner", [10, 0, 0]);
  const second = pick(design, "s_second/1", "corner", [30, 0, 0]);
  expect(await design.measure(1, [first, second])).toEqual({ kind: "distance", mm: 20 });
  design.close();
});

test("a design locked by another user can measure an edge without changing its history or saved bytes", async () => {
  const library = new FakeLibrary();
  library.jordanEdits();
  const editing = new Editing(library.runtime());
  const { design } = await open(local(), { saved: revision, editing, profile: "maker" });
  try {
    await waitFor(() => expect(editing.readOnly?.holder.by).toBe("jordan"));
    const prior = design.shown;
    const before = await design.pack();
    if (!before) throw new Error("Missing packed design");
    expect(await design.measure(1, [leftFront(design)])).toEqual({ kind: "length", mm: 10 });
    expect(design.shown).toBe(prior);
    expect(design.isSaved).toBe(true);
    expect(design.isUnkept).toBe(false);
    expect(await (await design.pack())?.arrayBuffer()).toEqual(await before.arrayBuffer());
  } finally {
    design.close();
  }
});

test("after a rebuild the old revision cannot be measured even when the body and pick still exist", async () => {
  const { design } = await open();
  const edge = leftFront(design);
  expect((await design.run({ type: "body.rename", body: edge.body, name: "Bracket" }))?.ok).toBe(true);
  await waitFor(() => expect(design.shown.view?.number).toBe(2));
  expect(await design.measure(1, [edge])).toBeUndefined();
  expect(await design.measure(2, [edge])).toEqual({ kind: "length", mm: 10 });
  design.close();
});

test("a newer pick supersedes a pending measurement for the same view", async () => {
  const { design } = await open();
  const old = design.measure(1, [leftFront(design)]);
  const latest = design.measure(1, [rightFront(design)]);
  expect(await old).toBeUndefined();
  expect(await latest).toEqual({ kind: "length", mm: 15 });
  design.close();
});

test("a measurement that cannot be posted does not leave the next request stuck", async () => {
  const { design, worker } = await open();
  const edge = leftFront(design);
  const sending = spyOn(worker, "postMessage").mockImplementationOnce(() => {
    throw new DOMException("Cannot post measurement", "DataCloneError");
  });
  try {
    expect(await design.measure(1, [edge])).toBeUndefined();
    expect(await design.measure(1, [edge])).toEqual({ kind: "length", mm: 10 });
  } finally {
    sending.mockRestore();
    design.close();
  }
});

test("a measurement already computed by the worker is ignored if another view arrives first", async () => {
  const worker = local();
  const held = Promise.withResolvers<() => void>();
  const delay = (event: Event) => {
    if (!(event instanceof MessageEvent)) return;
    const data: unknown = event.data;
    if (!isRecord(data) || data["type"] !== "measured") return;
    event.stopImmediatePropagation();
    worker.removeEventListener("message", delay);
    held.resolve(() => worker.dispatchEvent(new MessageEvent("message", { data })));
  };
  worker.addEventListener("message", delay);
  const { design } = await open(worker);
  const edge = leftFront(design);
  const old = design.measure(1, [edge]);
  const deliver = await held.promise;
  expect((await design.run({ type: "body.rename", body: edge.body, name: "Bracket" }))?.ok).toBe(true);
  await waitFor(() => expect(design.shown.view?.number).toBe(2));
  deliver();
  expect(await old).toBeUndefined();
  design.close();
});

test.each(["close", "worker fault"] as const)("a pending measurement ends without a result on %s", async (reason) => {
  const { design, worker } = await open();
  const edge = leftFront(design);
  const pending = design.measure(1, [edge]);
  if (reason === "close") design.close();
  else worker.break();
  expect(await pending).toBeUndefined();
  expect(await design.measure(1, [edge])).toBeUndefined();
  design.close();
});

test("a failed engine query cannot change the design or prevent another measurement", async () => {
  class RefusesOnce extends OtherEngine {
    #failed = false;
    override edgeLength(body: Body, edge: number) {
      if (!this.#failed) {
        this.#failed = true;
        throw new Error("Cannot measure");
      }
      return super.edgeLength(body, edge);
    }
  }
  const { design } = await open(local(new RefusesOnce()));
  const prior = design.shown;
  const edge = leftFront(design);
  expect(await design.measure(1, [edge])).toBeUndefined();
  expect(design.shown).toBe(prior);
  expect(await design.measure(1, [edge])).toEqual({ kind: "length", mm: 10 });
  design.close();
});
