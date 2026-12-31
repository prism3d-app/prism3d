import { expect, test } from "bun:test";
import { HOME, sightOf, standardView } from "../../../../../../shared/web/src/viewport/camera";
import { dragInPlate } from "../drag-plane";

test("a screen drag reprojects onto plate XY without changing height", () => {
  const sight = sightOf(HOME, [800, 600]);
  const from = sight.place([5, 7, 9]);
  const to = sight.place([13, 4, 9]);
  const [x, y, z] = dragInPlate(sight, [from[0], from[1]], [to[0], to[1]]);
  expect(x).toBeCloseTo(8);
  expect(y).toBeCloseTo(-3);
  expect(z).toBe(0);
});

test("an edge-on view moves along the visible plate direction without jumping in depth", () => {
  const sight = sightOf(standardView(HOME, "front"), [800, 600]);
  const from = sight.place([0, 0, 9]);
  const to = sight.place([7, 0, 9]);
  const [x, y, z] = dragInPlate(sight, [from[0], from[1]], [to[0], to[1] + 100]);
  expect(x).toBeCloseTo(7);
  expect(y).toBeCloseTo(0);
  expect(z).toBe(0);
});
