import { expect, test } from "bun:test";
import {
  brokenDesign,
  cap,
  coincidentDesign,
  mounted,
  repairTarget,
  repairTypes,
} from "../../build/__tests__/face-steps";
import { OtherEngine } from "../../build/__tests__/steps";
import type { Design } from "../../design/design";
import { DesignSession } from "../session";

function settled(session: DesignSession) {
  return new Promise<DesignSession["snapshot"]>((resolve) => {
    const look = () => {
      if (session.snapshot.isBuilding) return;
      unsubscribe();
      resolve(session.snapshot);
    };
    const unsubscribe = session.subscribe(look);
    look();
  });
}

async function open(design: Design = brokenDesign) {
  const session = new DesignSession({
    design,
    types: repairTypes,
    newId: () => "s_new1",
    start: async () => new OtherEngine(),
    onFault: (error) => {
      throw error;
    },
  });
  await settled(session);
  return session;
}

function pick(session: DesignSession, face: string, body = "s_tube/1") {
  const bodies = session.prepareFaceRepair(session.snapshot.state.number);
  const index = bodies?.find(({ id }) => id === body)?.topology.faces.findIndex(({ names }) => names.includes(face));
  if (index === undefined || index < 0) throw new Error(`No face ${face} on ${body}`);
  return { body, index };
}

test("one face replacement edits the nested input, rebuilds and can be undone in one step", async () => {
  const session = await open();
  const { number } = session.snapshot.state;
  expect(session.replaceFace(number, pick(session, "s_tube/end"))).toEqual({ ok: true, value: [] });
  expect(await settled(session)).toMatchObject({
    state: { number: 2, design: { steps: [brokenDesign.steps[0], mounted(cap), ...brokenDesign.steps.slice(2)] } },
    canUndo: true,
    failures: new Map(),
    view: { number: 2 },
  });
  expect(session.snapshot.repair).toBeUndefined();
  session.undo();
  expect(await settled(session)).toMatchObject({
    state: { number: 3, design: brokenDesign },
    canUndo: false,
    canRedo: true,
    repair: repairTarget,
  });
});

test("repair disappears during a rebuild and a previous state's pick cannot be used after it", async () => {
  const session = await open();
  const part = pick(session, "s_tube/start");
  expect(session.run({ type: "design.units", units: "in" }, 1, "person")).toEqual({ ok: true, value: [] });
  expect(session.snapshot.repair).toBeUndefined();
  expect(session.replaceFace(2, part)).toBeUndefined();
  const current = await settled(session);
  expect(current.repair).toEqual(repairTarget);
  expect(session.prepareFaceRepair(1)).toBeUndefined();
  expect(session.replaceFace(1, part)).toEqual({ ok: false, refusal: { code: "changed", state: 2 } });
  expect(session.snapshot).toBe(current);
});

test.each([
  ["missing body", { body: "s_none/1", index: 0 }],
  ["body from after the failure", { body: "s_pad1/1", index: 0 }],
  ["index not on the body", { body: "s_tube/1", index: 100 }],
  ["fractional index", { body: "s_tube/1", index: 0.5 }],
  ["invalid body ID", { body: "tube", index: 0 }],
  ["extra field", { body: "s_tube/1", index: 0, field: "input.fixings.0.on" }],
  ["missing part", null],
])("%s: a bad pick cannot change the snapshot or add undo history", async (_why, part) => {
  const session = await open();
  const before = session.snapshot;
  expect(session.replaceFace(1, part)).toEqual({ ok: false, refusal: { code: "invalid", field: "part" } });
  expect(session.snapshot).toBe(before);
  expect(session.snapshot.canUndo).toBe(false);
});

test("the curved wall of a cylinder cannot replace the failed face", async () => {
  const session = await open();
  const before = session.snapshot;
  expect(session.replaceFace(1, pick(session, "s_tube/side/round"))).toEqual({
    ok: false,
    refusal: { code: "invalid", field: "part" },
  });
  expect(session.snapshot).toBe(before);
});

test("a flat pick with two coincident indistinguishable faces cannot be saved", async () => {
  const session = await open(coincidentDesign);
  const before = session.snapshot;
  expect(before.repair).toEqual(repairTarget);
  expect(session.replaceFace(1, pick(session, "s_tube/end"))).toEqual({
    ok: false,
    refusal: { code: "invalid", field: "part" },
  });
  expect(session.snapshot).toBe(before);
});
