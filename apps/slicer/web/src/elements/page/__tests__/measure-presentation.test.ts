import { expect, test } from "bun:test";
import { NO_MARKS } from "@prism3d/shared/viewport";
import { measureMarks, measureValues, type Picks, pickNote } from "../measure-presentation";

const a = [0, 0, 2] as const;
const b = [4, 0, 2] as const;
const c = [0, 4, 2] as const;
const edge = {
  kind: "edge",
  ends: [
    [0, 0, 0],
    [4, 0, 0],
  ],
} as const;
const face = {
  kind: "face",
  normal: [0, 0, 1],
  triangles: [[a, b, c]],
  outline: [
    [a, b],
    [b, c],
    [c, a],
  ],
} as const;

test("edge and face marks draw the selected boundaries without changing the mesh", () => {
  const { strokes, tints } = measureMarks([edge, face]);
  expect(strokes[0]?.points).toEqual(new Float32Array([0, 0, 0, 4, 0, 0]));
  expect(strokes[1]?.points).toEqual(new Float32Array(face.outline.flat(2)));
  expect(tints).toEqual([]);
  expect(measureMarks([])).toBe(NO_MARKS);
});

test("feature values carry the correct unit and guidance distinguishes missing distance", () => {
  expect(measureValues([edge])).toEqual([{ label: "Length", text: "4.00 mm" }]);
  expect(measureValues([face])).toEqual([{ label: "Area", text: "8.00 mm²" }]);
  expect(measureValues([edge, face])).toEqual([{ label: "Shortest distance", text: "2.00 mm" }]);
  const picks: Picks = [face, face];
  const values = [{ label: "Plane angle", text: "0.00°" }];
  expect(pickNote(picks, "face", false, values)).toBe(
    "Approximate — measured from mesh triangles. Shortest distance is unavailable for these picks. Click to start a new pair.",
  );
});

test("a circular rim carries only its diameter and its own outline", () => {
  const rim = { kind: "rim", diameterMm: 12, outline: face.outline } as const;
  expect(measureValues([rim])).toEqual([{ label: "Diameter", text: "12.00 mm" }]);
  expect(measureMarks([rim]).strokes[0]?.points).toEqual(new Float32Array(face.outline.flat(2)));
  expect(pickNote([], "rim", false, [])).not.toBe(pickNote([], "rim", true, []));
});
