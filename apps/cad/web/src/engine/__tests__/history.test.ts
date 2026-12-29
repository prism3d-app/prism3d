import { expect, test } from "bun:test";
import type { ShapeHandle } from "occt-wasm";
import { ownSolids } from "../history";

test("if one shape cannot be claimed, release both the already owned and not-yet-claimed results", () => {
  const [one, two, three] = [11, 12, 13].map((shape) => shape as ShapeHandle) as [
    ShapeHandle,
    ShapeHandle,
    ShapeHandle,
  ];
  const held: number[] = [];
  const released: number[] = [];
  const kernel = {
    getSubShapes: () => [one, two, three],
    subShapesIndexed: () => new Uint32Array([0]),
    release: (shape: ShapeHandle) => {
      released.push(shape);
    },
  };
  expect(() =>
    ownSolids(
      kernel,
      { shape: 10 as ShapeHandle, names: [["s_step/end"]] },
      ({ shape }) => {
        if (shape === two) {
          kernel.release(shape);
          throw new Error("Invalid solid");
        }
        held.push(shape);
        return { handle: shape };
      },
      ({ handle }) => {
        held.splice(held.indexOf(handle), 1);
        released.push(handle);
      },
    ),
  ).toThrow("Invalid solid");
  expect(held).toEqual([]);
  expect(released.toSorted()).toEqual([11, 12, 13]);
});
