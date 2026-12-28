import { expect, test } from "bun:test";
import { measureValues } from "../measure-values";

test("size and volume use independent display units", () => {
  const body = { kind: "body", sizeMm: [50.8, 25.4, 12.7], volumeMm3: 25.4 ** 3 } as const;
  expect(measureValues(body, "in")).toEqual([
    { label: "Size", text: "2 × 1 × 0.5 in" },
    { label: "Volume", text: "1 in³" },
  ]);
  expect(measureValues(body, "mm")).toEqual([
    { label: "Size", text: "50.8 × 25.4 × 12.7 mm" },
    { label: "Volume", text: "16.387064 cm³" },
  ]);
});

test("a cylindrical face shows radius, diameter and area in the design's units", () => {
  expect(measureValues({ kind: "face", areaMm2: 25.4 ** 2, radiusMm: 12.7 }, "in")).toEqual([
    { label: "Radius", text: "0.5 in" },
    { label: "Diameter", text: "1 in" },
    { label: "Area", text: "1 in²" },
  ]);
});

test("edge length, shortest distance and a zero angle remain distinct readings", () => {
  expect(measureValues({ kind: "length", mm: 40, radiusMm: 2 }, "mm")).toEqual([
    { label: "Length", text: "40 mm" },
    { label: "Radius", text: "2 mm" },
    { label: "Diameter", text: "4 mm" },
  ]);
  expect(measureValues({ kind: "distance", mm: 10, degrees: 0 }, "mm")).toEqual([
    { label: "Shortest distance", text: "10 mm" },
    { label: "Angle", text: "0°" },
  ]);
});
