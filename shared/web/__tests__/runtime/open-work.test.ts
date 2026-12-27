import { expect, spyOn, test } from "bun:test";
import type { OpenSession, SessionState } from "../../src/runtime";
import { alice, bob, fixture } from "./fixture";

class Design implements OpenSession {
  readonly address = "/designs/one";
  state: SessionState = "open";
  #listener: (() => void) | undefined;
  closes = 0;
  constructor(readonly name = "Spool holder") {}
  subscribe(listener: () => void) {
    this.#listener = listener;
    return () => {
      this.#listener = undefined;
    };
  }
  become(state: SessionState) {
    this.state = state;
    this.#listener?.();
  }
  close() {
    this.closes++;
  }
}

const isDesign = (session: OpenSession): session is Design => session instanceof Design;

test("a page that opens again finds the session it left, and only its own", () => {
  const { openWork } = fixture().runtime;
  expect(openWork.find(isDesign)).toBeUndefined();
  const design = new Design();
  openWork.hold({ name: "Plate", address: "/plates/one", state: "open", subscribe: () => () => {}, close() {} });
  openWork.hold(design);
  expect(openWork.find(isDesign)).toBe(design);
  expect(openWork.sessions.map(({ name }) => name)).toEqual(["Plate", "Spool holder"]);
});

test("closing a session forgets it and closes it once", () => {
  const { openWork } = fixture().runtime;
  const design = new Design();
  openWork.hold(design);
  openWork.close(design);
  openWork.close(design);
  openWork.end();
  expect(design.closes).toBe(1);
  expect(openWork.sessions).toEqual([]);
});

test("a session outlives access that is not verified for a moment", () => {
  const { runtime } = fixture();
  const design = new Design();
  runtime.openWork.hold(design);
  runtime.setSession(null);
  runtime.setSession(alice);
  expect(runtime.openWork.find(isDesign)).toBe(design);
  expect(design.closes).toBe(0);
});

test("a reader hears of a session being held, changing and closing, and nothing after either ends", () => {
  const { openWork } = fixture().runtime;
  const states: string[][] = [];
  const stop = openWork.subscribe(() => states.push(openWork.sessions.map(({ state }) => state)));
  const design = new Design();
  openWork.hold(design);
  openWork.hold(design);
  design.become("working");
  openWork.close(design);
  design.become("stopped");
  expect(states).toEqual([["open"], ["working"], []]);

  stop();
  openWork.hold(new Design());
  expect(states).toHaveLength(3);
});

test("once access ends, a session held late closes at once until access is verified again", () => {
  const { runtime } = fixture();
  runtime.openWork.end();
  const late = new Design();
  runtime.openWork.hold(late);
  expect(late.closes).toBe(1);
  expect(runtime.openWork.sessions).toEqual([]);

  runtime.setSession(bob);
  const next = new Design();
  runtime.openWork.hold(next);
  expect(runtime.openWork.find(isDesign)).toBe(next);
});

test("a session that fails to close does not keep the others running", () => {
  const { openWork } = fixture().runtime;
  const fault = new Error("worker is gone");
  const design = new Design();
  const faulty = new Design("Faulty");
  faulty.close = () => {
    throw fault;
  };
  openWork.hold(faulty);
  openWork.hold(design);
  using reported = spyOn(globalThis, "reportError").mockImplementation(() => {});
  openWork.end();
  expect(reported.mock.calls).toEqual([[fault]]);
  expect(design.closes).toBe(1);
  expect(openWork.sessions).toEqual([]);
});

test("a reader or an unsubscribe that fails does not keep a session running", () => {
  const fault = new Error("reader failed");
  const fail = () => {
    throw fault;
  };
  using reported = spyOn(globalThis, "reportError").mockImplementation(() => {});
  const { openWork } = fixture().runtime;
  const watched = new Design();
  watched.subscribe = () => fail;
  const design = new Design();
  openWork.hold(watched);
  openWork.hold(design);
  openWork.subscribe(fail);
  openWork.end();
  expect([watched.closes, design.closes]).toEqual([1, 1]);
  expect(reported.mock.calls).toEqual([[fault], [fault]]);
});
