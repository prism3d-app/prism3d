import { describe, expect, test } from "bun:test";
import { apply } from "../apply";
import { randomId } from "../design";
import { readReference } from "../references";
import { block, outline, plate, types } from "./fixtures";

const end = `${block}/end`;
const front = `${block}/side/front`;
const left = `${block}/side/left`;
const face = { kind: "face", face: end };

describe("a reference to part of a body", () => {
  test.each([
    face,
    { ...face, near: [front] },
    { ...face, place: [2, 0, 1, 0] },
    { kind: "edge", faces: [end, front] },
    { kind: "corner", faces: [end, front, left] },
  ])("%j is read as it was saved", (reference) => {
    expect(readReference(reference)).toStrictEqual(reference as never);
  });

  const wrong: readonly object[] = [
    { kind: "face", face: "end" },
    { kind: "face", face: `${block}/END` },
    { kind: "face", face: `${block}/side/../x` },
    { kind: "face" },
    { ...face, near: [] },
    { ...face, near: Array.from({ length: 17 }, () => front) },
    { ...face, place: [2, 0, 1] },
    { ...face, place: [2, 0, 1, -1] },
    { ...face, index: 4 },
    { kind: "edge", faces: [end] },
    { kind: "edge", faces: [end, front, left] },
    { kind: "corner", faces: [end, front] },
  ];
  test.each(wrong)("%j is refused", (reference) => {
    expect(readReference(reference)).toBeUndefined();
  });
});

describe("a step that uses part of a body", () => {
  const add = (from: object, more: object = {}) =>
    apply(
      plate,
      { type: "step.add", step: "raise", name: "Rim", input: { from, height: "4 mm", result: "join" }, ...more },
      { types, by: "person", newId: randomId },
    );

  test("comes after every step that made its faces", () => {
    const between = { kind: "edge", faces: [end, `${outline}/end`] };
    expect(add(between).ok).toBe(true);
    expect(add(between, { before: block })).toEqual({
      ok: false,
      refusal: { code: "order", field: "input.from", step: block },
    });
    expect(add({ kind: "edge", faces: [end, "s_none/end"] })).toEqual({
      ok: false,
      refusal: { code: "not-found", field: "input.from" },
    });
  });

  test("does not need the steps that only help to tell pieces apart, but their IDs are not used again", () => {
    const added = add({ ...face, near: ["s_gone/side/left"] });
    if (!added.ok) throw new Error(added.refusal.code);
    const again = { type: "step.add", id: "s_gone", step: "outline", name: "New", input: { size: "1 mm" } };
    expect(apply(added.value.design, again, { types, by: "person", newId: randomId })).toEqual({
      ok: false,
      refusal: { code: "invalid", field: "id" },
    });
  });
});
