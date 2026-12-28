import { expect, test } from "bun:test";
import { stepNotices } from "../step-notices";

test("loose lines and points are one file note even when they span several worker pages", () => {
  expect(
    stepNotices([
      ...Array.from({ length: 201 }, (_, index) => ({
        kind: "step" as const,
        geometry: "curve" as const,
        name: `Line ${index}`,
        count: 3,
      })),
      { kind: "step", geometry: "point", name: "Origin", count: 1 },
    ]),
  ).toEqual([{ kind: "step-lines" }]);
});

test("the same part can have both a note and a warning, and warnings come first", () => {
  expect(
    stepNotices([
      { kind: "step", geometry: "point", name: null, count: 1 },
      { kind: "step-gaps", name: "Cover", number: 1 },
      { kind: "step", geometry: "surface", name: "Guide", count: 3 },
      { kind: "step-shape", name: "Cover", number: 2 },
      { kind: "step-shape", name: "Screw", number: 3 },
      { kind: "step", geometry: "surface", name: "Guide", count: 4 },
      { kind: "step-shape", name: "Cover", number: 4 },
      { kind: "step-gaps", name: "Cover", number: 5 },
    ]),
  ).toEqual([
    { kind: "step-shape", name: "Cover", count: 2 },
    { kind: "step-shape", name: "Screw", count: 1 },
    { kind: "step-gaps", name: "Cover", count: 2 },
    { kind: "step", geometry: "surface", name: "Guide", count: 7 },
    { kind: "step-lines" },
  ]);
});

test("unnamed solids keep their own part numbers, distinct from names which look like numbers", () => {
  expect(
    stepNotices([
      { kind: "step-gaps", name: null, number: 1 },
      { kind: "step-gaps", name: null, number: 2 },
      { kind: "step-gaps", name: "1", number: 3 },
    ]),
  ).toEqual([
    { kind: "step-gaps", name: null, number: 1, count: 1 },
    { kind: "step-gaps", name: null, number: 2, count: 1 },
    { kind: "step-gaps", name: "1", count: 1 },
  ]);
});
