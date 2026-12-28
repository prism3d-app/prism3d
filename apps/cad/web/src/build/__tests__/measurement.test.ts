import { expect, test } from "bun:test";
import { readMeasurement } from "../measurement";

test("a body reading needs exactly three finite nonnegative extents and a volume", () => {
  const valid = { kind: "body", sizeMm: [40, 30, 10], volumeMm3: 12000 } as const;
  expect(readMeasurement(valid)).toEqual(valid);
  for (const sizeMm of [
    [40, 30],
    [40, 30, 10, 1],
    [-1, 30, 10],
    [40, NaN, 10],
    [40, undefined, 10],
  ])
    expect(readMeasurement({ ...valid, sizeMm })).toBeUndefined();
  expect(readMeasurement({ ...valid, volumeMm3: Infinity })).toBeUndefined();
});

test("measurements accept only values applicable to their geometry and units", () => {
  const area = { kind: "face", areaMm2: 0 } as const;
  expect(readMeasurement(area)).toEqual(area);
  expect(readMeasurement({ ...area, radiusMm: 2 })).toEqual({ ...area, radiusMm: 2 });
  expect(readMeasurement({ ...area, radiusMm: -1 })).toBeUndefined();
  expect(readMeasurement({ ...area, degrees: 90 })).toBeUndefined();
  expect(readMeasurement({ kind: "distance", mm: 0, degrees: 90 })).toEqual({ kind: "distance", mm: 0, degrees: 90 });
  expect(readMeasurement({ kind: "distance", mm: 0, degrees: 91 })).toBeUndefined();
  expect(readMeasurement({ kind: "length", mm: 0, radiusMm: 2 })).toEqual({ kind: "length", mm: 0, radiusMm: 2 });
});
