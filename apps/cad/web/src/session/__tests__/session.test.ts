import { describe, expect, test } from "bun:test";
import { readSavedBodies } from "@prism3d/shared/cad";
import { leftEdge, OtherEngine, renumbered, rounded, slotted, types } from "../../build/__tests__/steps";
import type { ViewPart } from "../../build/measurement";
import type { Design, Json } from "../../design/design";
import { writeDesign } from "../../design/document";
import type { PartReference } from "../../design/references";
import { engine as real, rectangle } from "../../engine/__tests__/model";
import { type Engine, EngineFailure } from "../../engine/engine";
import { referenceTo } from "../../engine/find";
import { digestOfDesign, saved as savedPackage } from "../../package/__tests__/fixtures";
import { DesignSession } from "../session";

function open({ design = slotted, start }: { design?: Design; start?: () => Promise<Engine> } = {}) {
  const faults: unknown[] = [];
  const steps: string[] = [];
  const session = new DesignSession({
    design,
    types,
    newId: () => "s_new1",
    start: start ?? (async () => new OtherEngine()),
    onStep: (step) => steps.push(step),
    onFault: (error) => faults.push(error),
  });
  const send = (command: unknown, by: "person" | "agent" = "person") =>
    session.run(command, session.snapshot.state.number, by);
  return { session, faults, steps, send };
}

/** Wait until it is done with the newest state. */
function settled(session: DesignSession) {
  return new Promise<DesignSession["snapshot"]>((resolve) => {
    const look = () => {
      if (session.snapshot.isBuilding) return;
      stop();
      resolve(session.snapshot);
    };
    const stop = session.subscribe(look);
    look();
  });
}

const slot = (value: string) => ({ type: "parameter.change", parameter: "p_slot", value });
const rounding = (edges: readonly PartReference[], radius = "1 mm") => ({
  type: "step.add",
  step: "round",
  name: "Round",
  input: { edges: edges as unknown as Json, radius },
});

/** The front edge of the top, to the left of the slot, as a person would click it. */
function clicked(session: DesignSession) {
  const edges = session.snapshot.view?.bodies[0]?.topology.edges ?? [];
  const index = edges.findIndex(({ centre: [x, y, z] }) => x < 15 && y === 0 && z === 10);
  return session.referenceTo("edge", { body: 0, index });
}

/** The front edge on the left side of the slot changes length when the slot moves. */
function leftFront({ view }: DesignSession["snapshot"], slotAt: number): ViewPart {
  const body = view?.bodies[0];
  const index = body?.topology.edges.findIndex(({ centre: [x, y, z] }) => x === slotAt / 2 && y === 0 && z === 10);
  if (!body || index === undefined || index < 0) throw new Error("Missing front edge");
  return { body: body.id, kind: "edge", index };
}

describe("an open design", () => {
  test("is built when it opens and after each change, undo and redo", async () => {
    const { session, send } = open();
    expect(session.snapshot).toMatchObject({ isBuilding: true, canUndo: false });
    expect((await settled(session)).view?.number).toBe(1);
    expect(send(slot("20 mm")).ok).toBe(true);
    const changed = await settled(session);
    expect(changed).toMatchObject({ view: { number: 2 }, canUndo: true });
    session.undo();
    expect(await settled(session)).toMatchObject({ view: { number: 3 }, canUndo: false, canRedo: true });
    session.redo();
    const again = await settled(session);
    if (!changed.view) throw new Error("Expected a view after the change");
    expect(again.view).toEqual({ ...changed.view, number: 4 });
  });

  test("does nothing for a refused command, or when there is nothing to undo or redo", async () => {
    const { session, send } = open();
    const before = await settled(session);
    expect(send(slot("wide")).ok).toBe(false);
    session.undo();
    session.redo();
    session.retry();
    expect(session.snapshot).toBe(before);
  });

  test("shows only the newest of several quick changes", async () => {
    const engine = new OtherEngine();
    const { session, send } = open({ start: async () => engine });
    const seen: (number | undefined)[] = [];
    session.subscribe(() => seen.push(session.snapshot.view?.number));
    for (const value of ["16 mm", "17 mm", "18 mm"]) send(slot(value));
    expect((await settled(session)).view?.number).toBe(4);
    expect(new Set(seen)).toEqual(new Set([undefined, 4]));
    expect(engine.made).toEqual(["s_plate", "s_slot"]);
  });

  test("keeps the last good result in view while a step fails", async () => {
    const { session, send } = open();
    const good = await settled(session);
    send(rounding([leftEdge], "80 mm"));
    const failed = await settled(session);
    expect(failed.view).toBe(good.view);
    expect([...failed.failures.keys()]).toEqual(["s_new1"]);
    session.undo();
    expect(await settled(session)).toMatchObject({ view: { number: 3 }, failures: new Map() });
  });

  test("goes on when something that listens throws", async () => {
    const { session, faults } = open();
    const error = new Error("The panel broke");
    session.subscribe(() => {
      throw error;
    });
    const told = settled(session);
    expect(await told).toMatchObject({ view: { number: 1 } });
    expect(session.snapshot.stopped).toBeUndefined();
    expect(faults).toEqual([error]);
  });

  test("says nothing more once it is closed", async () => {
    const { session, send } = open();
    let told = 0;
    session.subscribe(() => {
      told += 1;
    });
    session.close();
    send(slot("20 mm"));
    await new Promise((done) => setTimeout(done, 50));
    expect(told).toBe(0);
    expect(session.snapshot.view).toBeUndefined();
  });

  test("shows nothing that was being built when it closed", async () => {
    const { session } = open();
    // The engine has started and the first step is done.
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
    session.close();
    await new Promise((done) => setTimeout(done, 50));
    expect(session.snapshot.view).toBeUndefined();
  });

  test("does not start the engine for a design with a step it does not have", async () => {
    const [first, ...others] = slotted.steps;
    if (!first) throw new Error("The design is empty");
    const design = { ...slotted, steps: [{ ...first, type: "acme/twist" }, ...others] };
    const start = () => Promise.reject(new Error("It was started"));
    const { session, faults } = open({ design, start });
    expect(session.snapshot.isBuilding).toBe(false);
    expect(session.snapshot.view).toBeUndefined();
    await Promise.resolve();
    expect(faults).toEqual([]);
  });
});

test("undo after a failed rebuild can still measure the last solid without building it again", async () => {
  let fail = false;
  const engine = new OtherEngine((step) => {
    if (fail && step === "s_slot") throw new EngineFailure("impossible");
  });
  const { session, send } = open({ start: async () => engine });
  const initial = await settled(session);
  const edge = leftFront(initial, 15);
  fail = true;
  send(slot("20 mm"));
  const failed = await settled(session);
  expect(failed.failures.get("s_slot")?.reason).toBe("impossible");
  expect(session.ask(2, (builder) => builder.measure([edge]))).toBeUndefined();
  expect(session.ask(1, (builder) => builder.measure([edge]))).toEqual({ kind: "length", mm: 15 });
  session.undo();
  expect(session.snapshot.view?.bodies).toBe(initial.view?.bodies);
  expect(session.ask(3, (builder) => builder.measure([edge]))).toEqual({ kind: "length", mm: 15 });
  expect(session.ask(1, (builder) => builder.measure([edge]))).toBeUndefined();
});

test("measurement refuses malformed, mixed-body and nonexistent picks", async () => {
  const { session } = open();
  const edge = leftFront(await settled(session), 15);
  const invalid: readonly unknown[] = [
    null,
    [],
    [null, edge],
    [{ ...edge, kind: "body", index: 1 }],
    [{ ...edge, kind: "body", index: 0 }, edge],
    [{ ...edge, kind: "face", index: 100 }],
    [{ ...edge, body: "s_other/1" }],
    [{ ...edge, index: -1 }],
    [{ ...edge, index: 1.5 }],
    [{ ...edge, index: 100 }],
    [edge, edge],
    [edge, edge, edge],
  ];
  for (const picks of invalid) expect(session.ask(1, (builder) => builder.measure(picks))).toBeUndefined();
  expect(session.ask(1, (builder) => builder.measure([edge]))).toEqual({ kind: "length", mm: 15 });
});

test("a faulty engine's drawing can be shown again on undo but its handles cannot be queried", async () => {
  let fail = false;
  const engine = new OtherEngine((step) => {
    if (fail && step === "s_slot") throw new EngineFailure("memory");
  });
  const { session, send } = open({ start: async () => engine });
  const initial = await settled(session);
  const edge = leftFront(initial, 15);
  fail = true;
  send(slot("20 mm"));
  expect((await settled(session)).stopped).toBe("memory");
  expect(session.ask(1, (builder) => builder.measure([edge]))).toBeUndefined();
  session.undo();
  expect(session.snapshot.view?.bodies).toBe(initial.view?.bodies);
  expect(session.ask(3, (builder) => builder.measure([edge]))).toBeUndefined();
});

test("publishing another successful view releases solids that only the previous view retained", async () => {
  const engine = new OtherEngine();
  const { session, send } = open({ start: async () => engine });
  await settled(session);
  for (const width of [20, 21, 22]) {
    send(slot(`${width} mm`));
    const latest = await settled(session);
    expect(session.ask(latest.state.number, (builder) => builder.measure([leftFront(latest, width)]))).toEqual({
      kind: "length",
      mm: width,
    });
    // The extruded plate is still reusable; only the currently shown cut of it should be alive beside it.
    expect(engine.held).toBe(2);
  }
});

test("a saved design after a failed step cannot supply the earlier shape for slicing", async () => {
  const { session, send } = open();
  const good = await settled(session);
  send(rounding([leftEdge], "80 mm"));
  const failed = await settled(session);
  expect([...failed.failures.keys()]).toEqual(["s_new1"]);
  if (!failed.view) throw new Error("Missing last successful shape");
  const file = await savedPackage({
    design: failed.state.design,
    result: {
      design: digestOfDesign(good.state.design),
      bodies: failed.view.bodies.map(({ id, drawing }) => ({ id, mesh: drawing.mesh })),
    },
  });
  expect(await readSavedBodies(file)).toEqual({ status: "out-of-date" });
  session.close();
});

test("the saved design is the same whichever engine shows it", async () => {
  const saved = async (engine: Engine) => {
    const { session, send } = open({ start: async () => engine });
    await settled(session);
    const edge = clicked(session);
    if (!edge) throw new Error("The edge could not be picked");
    expect(edge).toEqual(leftEdge);
    send(rounding([edge]));
    send(slot("22 mm"));
    expect((await settled(session)).failures.size).toBe(0);
    return writeDesign(session.snapshot.state.design);
  };
  expect(await saved(new OtherEngine())).toBe(await saved(real));
});

test("every part is saved the same, however the engine numbers it and orders the names of a merged face", () => {
  const plate = real.extrude("s_plate", rectangle({ x: 0, y: 0, width: 40, depth: 20 }), 10);
  const twin = real.extrude("s_twin", rectangle({ x: 0, y: 0, width: 20, depth: 20 }), 10);
  const slot = real.extrude("s_slot", rectangle({ x: 5, y: 0, width: 5, depth: 20, z: 6 }), 9);
  const [joined] = real.combine("join", plate, twin);
  const [body] = joined ? real.combine("cut", joined, slot) : [];
  if (!body) throw new Error("Nothing was left");
  const one = real.topology(body);
  const other = renumbered(one);
  expect(one.faces.some(({ names }) => names.length > 1)).toBe(true);
  for (const [kind, list] of [
    ["face", one.faces],
    ["edge", one.edges],
    ["corner", one.corners],
  ] as const) {
    for (const index of list.keys()) {
      const reference = referenceTo([one], kind, { body: 0, index });
      expect(reference).toBeDefined();
      expect(referenceTo([other], kind, { body: 0, index: list.length - 1 - index })).toEqual(reference);
    }
  }
});

test("nothing can be picked before there is a result", () => {
  expect(open().session.referenceTo("face", { body: 0, index: 0 })).toBeUndefined();
});

describe("a rebuild that takes long", () => {
  test("says which step it is at, and only builds what changed", async () => {
    const { session, steps, send } = open();
    await settled(session);
    expect(steps).toEqual(["s_base", "s_plate", "s_line", "s_slot"]);
    send(slot("20 mm"));
    await settled(session);
    expect(steps.slice(4)).toEqual(["s_line", "s_slot"]);
  });

  test("stops when asked, keeps the change and builds nothing until it is told to", async () => {
    const engine = new OtherEngine();
    const { session, send } = open({ start: async () => engine });
    const { view } = await settled(session);
    const made = engine.made.length;
    send(slot("20 mm"));
    session.pause();
    const stopped = { isBuilding: false, isPaused: true };
    expect(session.snapshot).toMatchObject({ ...stopped, state: { number: 2 } });
    send(slot("22 mm"));
    await new Promise((done) => setTimeout(done, 50));
    expect(session.snapshot).toMatchObject({ ...stopped, state: { number: 3 } });
    expect(session.snapshot.view).toBe(view);
    expect(engine.made).toHaveLength(made);
    session.retry();
    expect(await settled(session)).toMatchObject({ isPaused: false, view: { number: 3 } });
  });

  test("goes on with what it had built when it is told to at once", async () => {
    const engine = new OtherEngine();
    const { session } = open({ start: async () => engine });
    session.pause();
    session.retry();
    expect(await settled(session)).toMatchObject({ isPaused: false, view: { number: 1 } });
    expect(engine.made).toEqual(["s_plate", "s_slot"]);
  });

  test.each(["while it builds", "after it stopped"])("undo %s needs no building", async (when) => {
    const engine = new OtherEngine();
    const { session, send } = open({ start: async () => engine });
    const { view } = await settled(session);
    const made = engine.made.length;
    send(slot("20 mm"));
    if (when === "after it stopped") session.pause();
    session.undo();
    const shown = { isBuilding: false, isPaused: false, view: { number: 3, bodies: view?.bodies } };
    expect(session.snapshot).toMatchObject(shown);
    await new Promise((done) => setTimeout(done, 50));
    expect(session.snapshot).toMatchObject(shown);
    expect(engine.made).toHaveLength(made);
    session.redo();
    expect(await settled(session)).toMatchObject({ view: { number: 4 } });
  });

  test("has nothing to stop once it is done", async () => {
    const { session } = open();
    const before = await settled(session);
    session.pause();
    expect(session.snapshot).toBe(before);
  });
});

describe("when the engine stops", () => {
  const breaking = (error: Error) => {
    let isBroken = true;
    let started = 0;
    const start = async () => {
      started += 1;
      return new OtherEngine((step) => {
        if (isBroken && step === "s_slot") throw error;
      });
    };
    return { ...open({ start }), repair: () => (isBroken = false), started: () => started };
  };

  test.each([
    ["memory", new EngineFailure("memory")],
    ["fault", new Error("unreachable")],
  ] as const)("it says %s, keeps the design, and starts another on retry", async (stopped, error) => {
    const { session, faults, repair, started } = breaking(error);
    expect(await settled(session)).toMatchObject({ stopped, state: { design: slotted } });
    expect(faults).toEqual([error]);
    repair();
    session.retry();
    expect(await settled(session)).toMatchObject({ stopped: undefined, view: { number: 1 } });
    expect(started()).toBe(2);
  });

  test("it does not repeat a failure from before", async () => {
    const memory = new EngineFailure("memory");
    let isBroken = false;
    const start = async () =>
      new OtherEngine(() => {
        if (isBroken) throw memory;
      });
    const { session, send } = open({ start });
    await settled(session);
    send(rounding([leftEdge], "80 mm"));
    expect((await settled(session)).failures.size).toBe(1);
    isBroken = true;
    send(slot("20 mm"));
    const stopped = await settled(session);
    expect(stopped.stopped).toBe("memory");
    expect(stopped.failures.size).toBe(0);
  });

  test("undo puts back what is in view without it", async () => {
    let isFull = false;
    let started = 0;
    const start = async () => {
      started += 1;
      return new OtherEngine(() => {
        if (isFull) throw new EngineFailure("memory");
      });
    };
    const { session, send } = open({ start });
    await settled(session);
    isFull = true;
    send(slot("20 mm"));
    expect((await settled(session)).stopped).toBe("memory");
    session.undo();
    expect(session.snapshot).toMatchObject({ stopped: undefined, isBuilding: false, view: { number: 3 } });
    expect(started).toBe(1);
  });

  test("stopping before it could start says nothing more", async () => {
    const { session, faults } = open({ start: () => Promise.reject(new Error("It could not start")) });
    session.pause();
    await new Promise((done) => setTimeout(done, 50));
    expect(session.snapshot).toMatchObject({ isPaused: true, stopped: undefined });
    expect(faults).toEqual([]);
  });

  test("a change starts another too", async () => {
    const { session, send, repair } = breaking(new EngineFailure("memory"));
    await settled(session);
    repair();
    send(slot("20 mm"));
    expect(await settled(session)).toMatchObject({ stopped: undefined, view: { number: 2 } });
  });

  test("a start that failed for an older state is told once, for the newest", async () => {
    const { session, faults, send } = open({ start: () => Promise.reject(new Error("offline")) });
    send(slot("20 mm"));
    expect((await settled(session)).stopped).toBe("fault");
    expect(faults).toHaveLength(1);
  });
});

test("a design that opens with a rounded edge is built whole", async () => {
  const design = { ...slotted, steps: [...slotted.steps, rounded("s_round", [leftEdge])] };
  const { session } = open({ design });
  const { view } = await settled(session);
  const names = view?.bodies[0]?.topology.faces.flatMap((face) => face.names) ?? [];
  expect(names.filter((name) => name.startsWith("s_round/"))).toEqual(["s_round/round/edge_1"]);
});
