import { expect, test } from "bun:test";
import { canRunCad } from "../support";

test("a browser with everything the engine uses can run CAD", () => {
  expect(canRunCad()).toBe(true);
});

test("one that refuses the instructions, or has no WebAssembly, cannot", () => {
  expect(canRunCad({ validate: () => false })).toBe(false);
  const { WebAssembly } = globalThis;
  Reflect.deleteProperty(globalThis, "WebAssembly");
  try {
    expect(canRunCad()).toBe(false);
  } finally {
    Object.assign(globalThis, { WebAssembly });
  }
});
