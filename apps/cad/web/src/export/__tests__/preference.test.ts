import { afterEach, expect, test } from "bun:test";
import { lastFormat, rememberFormat } from "../preference";

afterEach(() => localStorage.clear());

test("an export starts on 3MF, then on the format this browser used last", () => {
  expect(lastFormat()).toBe("3mf");

  rememberFormat("step");

  expect(lastFormat()).toBe("step");
});

test("a kept format that CAD does not write is ignored", () => {
  localStorage.setItem("prism3d-cad-export-format", "obj");

  expect(lastFormat()).toBe("3mf");
});

test("a browser that keeps nothing starts every export on 3MF", () => {
  const { localStorage: kept } = globalThis;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: undefined });
  try {
    rememberFormat("stl");

    expect(lastFormat()).toBe("3mf");
  } finally {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: kept });
  }
  expect(lastFormat()).toBe("3mf");
});
