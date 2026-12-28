import { expect, test } from "bun:test";
import { marksOf } from "../marks";
import { wholeBody } from "../parts";
import { Selection } from "../selection";
import { drawn, partAt, partsOf, plate } from "./models";

const models = drawn([plate]);
const face = partAt(models, "face", [20, 0, 5]);
const edge = partAt(models, "edge", [0, 10, 10]);
const corner = partAt(models, "corner", [0, 0, 0]);

function marked(change: (selection: Selection) => void, all = models) {
  const selection = new Selection();
  selection.follow(all);
  change(selection);
  return { selection, ...marksOf(selection) };
}

test("every body in view shows its edges", () => {
  const { strokes, tints } = marked(() => undefined);
  expect(strokes.map(({ points }) => points)).toEqual([partsOf(models[0]).lines.points]);
  expect(tints).toEqual([]);
  expect(marked(() => undefined, [{ ...(models[0] ?? never()), isHidden: true }]).strokes).toEqual([]);
});

test("a selected face has a thick outline and a tint, and one pointed at only a thin dashed outline", () => {
  const { strokes, tints, selection } = marked(() => undefined);
  expect([strokes.length, tints.length]).toEqual([1, 0]);
  selection.click(face, false);
  const chosen = marksOf(selection);
  const [, outline] = chosen.strokes;
  expect(outline?.points).toHaveLength(4 * 6);
  expect(outline?.dash).toBeUndefined();
  const range = partsOf(models[0]).faces.find((one) => one.face === face.index);
  expect(chosen.tints).toMatchObject([{ geometry: models[0]?.mesh, first: range?.first, count: range?.count }]);

  selection.point(face);
  const both = marksOf(selection);
  const light = both.strokes[2];
  expect(light?.points).toEqual(outline?.points as Float32Array);
  expect(light?.dash).toBeGreaterThan(0);
  expect(light?.width).toBeLessThan(outline?.width ?? 0);
  // The view knows the outline by its object, and does not take it in again.
  expect(both.strokes[1]?.points).toBe(outline?.points as Float32Array);
});

test("an edge is drawn along itself, and a corner is a dot that is larger once selected", () => {
  const { strokes, tints } = marked((selection) => {
    selection.click(edge, false);
    selection.click(corner, true);
    selection.point({ ...corner });
  });
  const [, line, dot, light] = strokes;
  expect([...(line?.points ?? [])].filter((_, at) => at % 3 === 2)).toEqual([10, 10]);
  expect([...(dot?.points ?? [])]).toEqual([0, 0, 0, 0, 0, 0]);
  expect(light?.dash).toBeUndefined();
  expect(light?.width).toBeLessThan(dot?.width ?? 0);
  expect(tints).toEqual([]);
});

test("a model with too many edges to tell apart is shown without them", () => {
  const [model = never()] = models;
  const parts = partsOf(model);
  const lines = { ...parts.lines, points: new Float32Array(200_001 * 6) };
  expect(marked(() => undefined, [{ ...model, parts: { ...parts, lines } }]).strokes).toEqual([]);
});

test("a whole body is outlined without tint; a box preview stays dashed until it is picked", () => {
  const { selection } = marked(() => undefined);
  const whole = wholeBody("s_plate/1");
  const preview = marksOf(selection, [whole]);
  expect(preview.strokes[1]?.points).toBe(partsOf(models[0]).lines.points);
  expect(preview.strokes[1]?.dash).toBeGreaterThan(0);
  expect(selection.picked).toEqual([]);
  selection.add([whole]);
  const chosen = marksOf(selection);
  expect(chosen.strokes[1]?.points).toBe(partsOf(models[0]).lines.points);
  expect(chosen.strokes[1]?.dash).toBeUndefined();
  expect(chosen.tints).toEqual([]);
});

function never(): never {
  throw new Error("Nothing was built");
}
