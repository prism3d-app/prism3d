import { expect, test } from "bun:test";
import { atPoint, byPoints, emptySketch, unitInput } from "../sketch-input";

test("a corner pick preserves the selected side count and sets radius and orientation", () => {
  const draft = emptySketch("polygon", "yz");
  if (draft.shape !== "polygon") throw new Error("Expected a polygon draft");
  const picking = atPoint({ ...draft, sides: "3 + 2" }, [11, -2], "mm");
  if (picking.shape !== "polygon") throw new Error("Expected a polygon pick");
  const placed = byPoints(picking, [11, -2], [8, 2], "mm");
  expect(placed).toEqual({
    shape: "polygon",
    plane: "yz",
    x: "11 mm",
    y: "-2 mm",
    sides: "3 + 2",
    radius: "5 mm",
    angle: "126.8698976458 deg",
  });
});

test("typed polygons use the design unit for lengths, degrees for orientation, and no unit for sides", () => {
  const draft = emptySketch("polygon", "xy");
  if (draft.shape !== "polygon") throw new Error("Expected a polygon draft");
  expect(unitInput({ ...draft, x: "1", y: "-2", sides: "3 * 2", radius: "0.5", angle: "-30" }, "in")).toEqual({
    shape: "polygon",
    plane: "xy",
    x: "1 in",
    y: "-2 in",
    sides: "3 * 2",
    radius: "0.5 in",
    angle: "-30 deg",
  });
});
