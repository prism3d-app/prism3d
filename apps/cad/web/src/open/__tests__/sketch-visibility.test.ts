import { expect, test } from "bun:test";
import { SketchVisibility } from "../sketch-visibility";
import { profile } from "./cut-fixture";

test("refused outline packets do not replace the last usable outlines", () => {
  const visibility = new SketchVisibility();
  const step = profile("s_test", 0, 0, 20, 10);
  const steps = [step];
  const line = new Float32Array([0, 0, 0, 10, 0, 0]);
  visibility.receive(new Map([[step.id, line]]));
  expect(visibility.has(step)).toBe(true);
  const retained = visibility.visible(steps);
  for (const packet of [
    null,
    new Map([["not a step", line]]),
    new Map([[step.id, [0, 0, 0, 10, 0, 0]]]),
    new Map([[step.id, new Float32Array()]]),
    new Map([[step.id, new Float32Array(5)]]),
    new Map([[step.id, new Float32Array([0, 0, 0, Infinity, 0, 0])]]),
  ]) {
    visibility.receive(packet);
    expect(visibility.visible(steps)).toBe(retained);
  }
  visibility.receive(new Map());
  expect(visibility.visible(steps)).toEqual([]);
});
