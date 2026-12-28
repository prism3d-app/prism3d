import { expect, test } from "bun:test";
import type { Point } from "../../engine/engine";
import { namesOf } from "../names";
import type { Picked } from "../parts";
import { drawn, hole, partAt, partsOf, plate, slot } from "./models";

const models = drawn([plate, slot, hole]);
const names = namesOf(partsOf(models[0]));
const nameAt = (kind: Picked["kind"], centre: Point) => names[kind][partAt(models, kind, centre).index];

test("parts are named after the side they are on", () => {
  expect(nameAt("face", [0, 10, 5])).toBe("Left face");
  expect(nameAt("face", [40, 10, 5])).toBe("Right face");
  expect(nameAt("face", [30, 10, 5])).toBe("Hole wall");
  expect(nameAt("edge", [0, 10, 10])).toBe("Left top edge");
  expect(nameAt("edge", [40, 0, 5])).toBe("Front right edge");
  expect(nameAt("edge", [30, 10, 10])).toBe("Top hole edge");
  expect(nameAt("corner", [0, 0, 10])).toBe("Front left top corner");
});

test("a slot does not take the names of the edges around the plate", () => {
  expect(nameAt("edge", [28, 0, 10])).toBe("Front top edge");
  expect(nameAt("edge", [5, 0, 10])).toBe("Front top edge 2");
  expect(nameAt("edge", [16, 10, 10])).toBe("Left top edge 2");
});

test("the outermost of several has the plain name, and the others a number", () => {
  // The floor of the slot looks up too.
  expect(nameAt("face", [13, 10, 6])).toBe("Top face 3");
  expect([...names.face].filter((name) => name.startsWith("Top face")).sort()).toEqual([
    "Top face",
    "Top face 2",
    "Top face 3",
  ]);
});

test("no two parts of a body have the same name, and the names are kept with it", () => {
  for (const all of Object.values(names)) expect(new Set(all).size).toBe(all.length);
  expect(namesOf(partsOf(models[0]))).toBe(names);
});

test("a round wall and a sloped or curved face say so", () => {
  const post = drawn([{ id: "s_post", do: "join", x: 0, y: 0, radius: 5, height: 10 }]);
  expect(namesOf(partsOf(post[0])).face.toSorted()).toEqual(["Bottom face", "Round face", "Top face"]);
  const parts = partsOf(post[0]);
  const tilted = {
    ...parts,
    forms: [{ kind: "curved" }, { kind: "flat", normal: [0.6, 0, 0.8] }, ...parts.forms.slice(2)],
  };
  expect(namesOf(tilted as typeof parts).face.slice(0, 2)).toEqual(["Curved face", "Sloped face"]);
});
