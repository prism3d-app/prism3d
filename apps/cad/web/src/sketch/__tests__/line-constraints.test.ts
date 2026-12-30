import { expect, test } from "bun:test";
import { EMPTY_DESIGN, type Step } from "../../design/design";
import { readDesign, writeDesign } from "../../design/document";
import { STEP_TYPES } from "../../step-types";
import { readSketch, type SketchInput, sketchInputOf, writeSketchInput } from "../sketch";

const origin = { plane: "xy", x: "0 mm", y: "0 mm" } as const;
const free = { id: "lead", length: "12 mm", angle: "0 deg" };
const arc = { kind: "arc", id: "rim", radius: "4 mm", start: "0 deg", sweep: "90 deg" } as const;
const bezier = {
  kind: "bezier",
  id: "bend",
  startHandleX: "1 mm",
  startHandleY: "2 mm",
  endHandleX: "2 mm",
  endHandleY: "2 mm",
  endX: "3 mm",
  endY: "0 mm",
} as const;
const saved = (input: Step["input"], version = 14): Step => ({
  id: "s_base",
  type: "sketch",
  version,
  name: "Outline",
  enabled: true,
  madeBy: "person",
  input,
});

test.each([
  { ...free, axis: "horizontal" },
  { ...free, axis: "horizontal", driving: "length", angle: "180 deg" },
  { ...free, axis: "vertical", angle: "90 deg" },
  { ...free, axis: "vertical", driving: "length", angle: "-90 deg" },
  { ...free, driving: "length" },
  { ...free, driving: "angle", angle: " 90 deg / 2 " },
  { ...free, driving: "both", length: " 6 mm * 2 " },
  free,
] as const)("v14 preserves only explicit line constraints and the exact formulas in %j", (segment) => {
  const inputs: SketchInput[] = [
    { ...origin, shape: "line", segments: [segment] },
    { ...origin, shape: "path", segments: [arc, { ...segment, kind: "line" }] },
  ];
  for (const input of inputs) {
    const step = saved(writeSketchInput(input));
    const design = { ...EMPTY_DESIGN, steps: [step] };
    expect(readDesign(writeDesign(design), STEP_TYPES)).toEqual({ status: "ready", design, unavailable: [] });
    expect(sketchInputOf(step)).toStrictEqual(input);
  }
});

test.each([
  ["horizontal", "0 deg", [12, 0]],
  ["horizontal", "180 deg", [-12, 0]],
  ["vertical", "90 deg", [0, 12]],
  ["vertical", "-90 deg", [0, -12]],
] as const)("a %s line at %s previews with no drift in either chain", (axis, angle, to) => {
  const segment = { ...free, angle, axis };
  const expected = { kind: "line", item: "lead", from: [0, 0], to };
  expect(readSketch({ ...origin, shape: "line", segments: [segment] }, EMPTY_DESIGN)).toMatchObject({
    curves: [expected],
  });
  const path: SketchInput = { ...origin, shape: "path", segments: [{ ...segment, kind: "line" }, arc] };
  expect(readSketch(path, EMPTY_DESIGN)).toMatchObject({ curves: [expected, { item: "rim", from: to }] });
});

function expectDamaged(input: Step["input"], field: string) {
  const step = saved(input);
  const file = writeDesign({ ...EMPTY_DESIGN, steps: [step] });
  expect(readDesign(file, STEP_TYPES)).toEqual({ status: "damaged", field: `steps.0.input.segments.${field}` });
  expect(sketchInputOf(step)).toBeUndefined();
}

test.each([
  [{ axis: "horizontal", driving: "angle" }, "axis"],
  [{ axis: "vertical", angle: "-90 deg", driving: "both" }, "axis"],
  [{ axis: "horizontal", angle: "90 deg" }, "angle"],
  [{ axis: "vertical" }, "angle"],
  [{ axis: "horizontal", angle: "0 deg " }, "angle"],
  [{ axis: "horizontal", angle: "180 deg * 0" }, "angle"],
  [{ axis: "horizontal", angle: "-180 deg" }, "angle"],
  [{ axis: "vertical", angle: "270 deg" }, "angle"],
  [{ axis: "vertical", angle: "90.0 deg" }, "angle"],
] as const)("preview and saved sketches refuse a conflicting or noncanonical line %j", (change, field) => {
  const segment = { ...free, ...change };
  const chain = { ...origin, shape: "line", segments: [segment] } as const;
  const path = { ...origin, shape: "path", segments: [arc, { kind: "line", ...segment }] } as const;
  expect(readSketch(chain, EMPTY_DESIGN)).toBeUndefined();
  expect(readSketch(path, EMPTY_DESIGN)).toBeUndefined();
  expectDamaged(chain, `0.${field}`);
  expectDamaged(path, `1.${field}`);
});

test.each([
  [{ driving: "neither" }, "driving"],
  [{ axis: "diagonal" }, "axis"],
] as const)("a saved line rejects an unknown choice %j", (change, field) => {
  expectDamaged({ ...origin, shape: "line", segments: [{ ...free, ...change }] }, `0.${field}`);
});

test.each([
  [{ ...arc, driving: "length" }, "driving"],
  [{ ...arc, axis: "horizontal" }, "axis"],
  [{ ...bezier, driving: "both" }, "driving"],
  [{ ...bezier, axis: "vertical" }, "axis"],
] as const)("a curve cannot carry line constraints %j", (segment, field) => {
  const input = { ...origin, shape: "path", segments: [segment] } as const;
  expect(readSketch(input, EMPTY_DESIGN)).toBeUndefined();
  expectDamaged(input, `0.${field}`);
});

test.each([4, 5, 9, 12, 13])("v%i retains free lines and rejects either new field even on a path", (version) => {
  const chain = { ...origin, shape: "line", segments: [free] } as const;
  const path = { ...origin, shape: "path", segments: [arc, { kind: "line", ...free }] } as const;
  expect(sketchInputOf(saved(chain, version))).toStrictEqual(chain);
  if (version >= 5) expect(sketchInputOf(saved(path, version))).toStrictEqual(path);
  for (const field of [{ driving: "length" }, { axis: "horizontal" }]) {
    const segment = { ...free, ...field };
    expect(sketchInputOf(saved({ ...chain, segments: [segment] }, version))).toBeUndefined();
    const tagged = { ...path, segments: [arc, { kind: "line", ...segment }] };
    expect(sketchInputOf(saved(tagged, version))).toBeUndefined();
  }
});
