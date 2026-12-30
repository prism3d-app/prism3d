import { expect, test } from "bun:test";
import { EMPTY_DESIGN } from "../../design/design";
import { type PathAt, pathShape, readPath } from "../path";

test("an arc starts at the previous line end using its own radial start and signed sweep", () => {
  const path: PathAt<string> = {
    shape: "path",
    plane: "xz",
    x: "1 mm",
    y: "2 mm",
    segments: [
      { kind: "line", id: "lead", length: "2 mm", angle: "0 deg" },
      { kind: "arc", id: "bend", radius: "2 * 2 mm", start: "180 deg", sweep: "-90 deg" },
      { kind: "line", id: "tail", length: "1 mm", angle: "-90 deg" },
    ],
  };
  expect(readPath(path, EMPTY_DESIGN)).toMatchObject({
    shape: "path",
    plane: "xz",
    x: 1,
    y: 2,
    open: true,
    curves: [
      { kind: "line", item: "lead", from: [1, 2], to: [3, 2] },
      {
        kind: "arc",
        item: "bend",
        centre: [7, 2],
        radius: 4,
        from: [3, 2],
        to: [7, 6],
      },
      { kind: "line", item: "tail", from: [7, 6], to: [7, 5] },
    ],
  });
});

const semicircle: PathAt<number> = {
  shape: "path",
  plane: "xy",
  x: 1,
  y: 2,
  segments: [
    { kind: "arc", id: "rim", radius: 3, start: 0, sweep: 180 },
    { kind: "line", id: "diameter", length: 6, angle: 0 },
  ],
};

test("a first arc uses the anchor as its centre; meeting endpoints are not an implicit close", () => {
  const open = pathShape(semicircle);
  expect(open).toMatchObject({
    open: true,
    curves: [
      { kind: "arc", item: "rim", centre: [1, 2], from: [4, 2], to: [-2, 2] },
      { kind: "line", item: "diameter", from: [-2, 2], to: [4, 2] },
    ],
  });
  const closed = pathShape({ ...semicircle, close: "join" });
  if (!closed) throw new Error("Expected a closed path");
  expect(closed.open).toBeUndefined();
  expect(closed.curves.map(({ item }) => item)).toEqual(["rim", "diameter"]);
});

test("an unplaced draft resolves its anchor without creating a curve", () => {
  expect(readPath({ shape: "path", plane: "yz", x: "2 * 3 mm", y: "3 mm", segments: [] }, EMPTY_DESIGN)).toEqual({
    shape: "path",
    plane: "yz",
    x: 6,
    y: 3,
    curves: [],
    open: true,
  });
});

test.each([
  ["a zero radius", { radius: "0 mm", start: "0 deg", sweep: "90 deg" }],
  ["a zero sweep", { radius: "4 mm", start: "0 deg", sweep: "0 deg" }],
  ["a full revolution", { radius: "4 mm", start: "0 deg", sweep: "360 deg" }],
  ["a length as a start angle", { radius: "4 mm", start: "0 mm", sweep: "90 deg" }],
] as const)("an arc with %s has no resolved sketch", (_reason, values) => {
  expect(
    readPath(
      { shape: "path", plane: "xy", x: "0 mm", y: "0 mm", segments: [{ kind: "arc", id: "bend", ...values }] },
      EMPTY_DESIGN,
    ),
  ).toBeUndefined();
});

const curve = {
  kind: "bezier",
  id: "curve",
  startHandleX: "reach",
  startHandleY: "0 mm",
  endHandleX: "reach",
  endHandleY: "2 * reach",
  endX: "0 mm",
  endY: "2 * reach",
} as const;
const reach = { id: "p_reach", name: "reach", kind: "length", value: "6 mm", note: "" } as const;

test("a curve starts where the chain is and resolves its handles and end from formulas", () => {
  const design = { ...EMPTY_DESIGN, parameters: [reach] };
  const lead = { kind: "line", id: "lead", length: "reach", angle: "180 deg" } as const;
  const path = readPath({ shape: "path", plane: "xz", x: "6 mm", y: "0 mm", segments: [lead, curve] }, design);
  expect(path?.open).toBe(true);
  expect(path?.curves).toEqual([
    { kind: "line", item: "lead", from: [6, 0], to: [0, 0] },
    {
      kind: "bezier",
      item: "curve",
      from: [0, 0],
      to: [0, 12],
      handles: [
        [6, 0],
        [6, 12],
      ],
    },
  ]);
  const first = readPath(
    { shape: "path", plane: "xy", x: "1 mm", y: "2 mm", segments: [curve], close: "back" },
    design,
  );
  expect(first?.curves.map(({ item, from }) => [item, from])).toEqual([
    ["curve", [1, 2]],
    ["back", [0, 12]],
  ]);
});

test.each([
  ["an end at its start", { endX: "0 mm", endY: "0 mm" }],
  ["an angle as a position", { endHandleX: "30 deg" }],
  ["an unknown parameter", { startHandleY: "missing" }],
] as const)("a curve with %s has no resolved sketch", (_reason, values) => {
  const design = { ...EMPTY_DESIGN, parameters: [reach] };
  const segments = [{ ...curve, ...values }];
  expect(readPath({ shape: "path", plane: "xy", x: "0 mm", y: "0 mm", segments }, design)).toBeUndefined();
});
