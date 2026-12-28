import { expect, test } from "bun:test";
import { type Fields, faceLeaf, leaves, replaceFaceInput } from "../fields";

const face = { kind: "reference", to: ["face"] } as const;
const group = { kind: "group", fields: { on: face, size: { kind: "formula", of: "length" } } } as const;

test("replacing a face inside a group inside a list preserves siblings and formula text", () => {
  const fields: Fields = { stack: { kind: "list", of: group, min: 2, max: 2 } };
  const first = { on: { kind: "face", face: "s_base/start" }, size: "2 mm" };
  const second = { on: { kind: "face", face: "s_base/gone" }, size: "2 * 3 mm" };
  const input = { stack: [first, second] };
  const leaf = faceLeaf([...leaves(fields, input)], "input.stack.1.on");
  if (!leaf) throw new Error("The missing face did not identify a leaf");
  const picked = { kind: "face", face: "s_base/end" } as const;
  expect(replaceFaceInput(input, leaf, picked)).toEqual({ stack: [first, { on: picked, size: "2 * 3 mm" }] });
  expect(input.stack).toEqual([first, second]);
});

test("a diagnostic path that could name two fields does not identify a leaf to replace", () => {
  const fields: Fields = { "plate.on": face, plate: group };
  const on = { kind: "face", face: "s_base/end" };
  const entries = [...leaves(fields, { "plate.on": on, plate: { on, size: "2 mm" } })];
  expect(faceLeaf(entries, "input.plate.on")).toBeUndefined();
});
