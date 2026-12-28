import { expect, test } from "bun:test";
import { drawn, partAt, plate } from "../../select/__tests__/models";
import { flatFace } from "../../select/face";
import type { Model } from "../../select/parts";
import { handlePoint, planeOf, readDistance, showDistance, standardSection, visibleCenter } from "../plane";

function front() {
  const section = standardSection("front", [20, 10, 5]);
  if (!section) throw new Error("Missing front plane");
  return section;
}

test("a standard section starts in the middle and the flip keeps the same plane", () => {
  const initial = front();
  expect(initial.distance).toBe(10);
  expect(planeOf(initial)).toEqual({ normal: [0, -1, 0], offset: -10 });
  const flipped = { ...initial, flipped: true };
  expect(planeOf(flipped)).toEqual({ normal: [0, 1, 0], offset: 10 });
  expect(handlePoint(flipped, [27, 2, 8])).toEqual([27, 10, 8]);
  expect(handlePoint(initial, undefined)).toEqual([0, 10, 0]);
  expect(standardSection("face", undefined)).toBeUndefined();
  expect(standardSection("top", undefined)?.distance).toBe(0);
});

test("a hidden, absent or curved face cannot set the plane", () => {
  const models = drawn([plate]);
  const frontFace = partAt(models, "face", [20, 0, 5]);
  expect(flatFace(models, frontFace)).toEqual({ normal: [0, -1, 0], point: [20, 0, 5] });
  expect(flatFace(models, partAt(models, "edge", [20, 0, 10]))).toBeUndefined();
  expect(flatFace([], frontFace)).toBeUndefined();
  expect(flatFace(models, { ...frontFace, index: -1 })).toBeUndefined();
  expect(
    flatFace(
      models.map((model) => ({ ...model, isHidden: true })),
      frontFace,
    ),
  ).toBeUndefined();
  const round = drawn([{ id: "s_post", do: "join", x: 20, y: 10, radius: 9, height: 10 }], ["s_post/1"]);
  expect(flatFace(round, partAt(round, "face", [20, 10, 5]))).toBeUndefined();
});

test("the arrow's starting place only uses the visible bodies", () => {
  const bodies = drawn([plate]);
  const unit = bodies[0];
  if (!unit) throw new Error("Missing body");
  expect(visibleCenter(bodies)).toEqual([20, 10, 5]);
  const other: Model = {
    ...unit,
    id: "s_copy/1",
    isHidden: true,
    mesh: { ...unit.mesh, points: unit.mesh.points.map((one) => one + 12) },
  };
  expect(visibleCenter([...bodies, other])).toEqual([20, 10, 5]);
  expect(visibleCenter([...bodies, { ...other, isHidden: false }])).toEqual([26, 16, 11]);
  expect(visibleCenter([other])).toBeUndefined();
});

test("the distance accepts the design unit or an explicit length, not an angle", () => {
  expect(readDistance(" -1.5 ", "in")).toBeCloseTo(-38.1, 10);
  expect(readDistance("2.54 cm", "in")).toBe(25.4);
  expect(readDistance("12", "mm")).toBe(12);
  expect(readDistance("12 deg", "mm")).toBeUndefined();
  expect(readDistance("12 m", "mm")).toBeUndefined();
  expect(readDistance("", "in")).toBeUndefined();
  expect(showDistance(38.1, "in")).toBe("1.5 in");
});
