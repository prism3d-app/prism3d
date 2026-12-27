import { expect, spyOn, test } from "bun:test";
import type { OpenSession } from "../../src/runtime";
import { alice, bob, fixture } from "./fixture";

class Design implements OpenSession {
  readonly address = "/designs/one";
  readonly working = true;
  closes = 0;
  constructor(readonly name = "Spool holder") {}
  close() {
    this.closes++;
  }
}

const isDesign = (session: OpenSession): session is Design => session instanceof Design;

test("a page that opens again finds the session it left, and only its own", () => {
  const { openWork } = fixture().runtime;
  expect(openWork.find(isDesign)).toBeUndefined();
  const design = new Design();
  openWork.hold({ name: "Plate", address: "/plates/one", working: false, close() {} });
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
  openWork.hold({
    ...new Design("Faulty"),
    close() {
      throw fault;
    },
  });
  openWork.hold(design);
  using reported = spyOn(globalThis, "reportError").mockImplementation(() => {});
  openWork.end();
  expect(reported.mock.calls).toEqual([[fault]]);
  expect(design.closes).toBe(1);
  expect(openWork.sessions).toEqual([]);
});
