import { expect, test } from "bun:test";
import type { ShapeHandle } from "occt-wasm";
import { isFaceName } from "../../design/names";
import { namedStepSolids } from "../step-names";

const asHandle = (id: number) => id as ShapeHandle;
const body = asHandle(100);
const other = asHandle(200);

function reader(order: readonly number[], serialize = (face: ShapeHandle) => Uint8Array.of(face % 10)) {
  const released: number[] = [];
  const kernel = {
    getSubShapes: () => order.map(asHandle),
    toBREPBinary: serialize,
    release: (face: ShapeHandle) => void released.push(face),
  };
  return { kernel, released };
}

test("exact STEP face signatures survive reordering and separate identical assembly occurrences", () => {
  const first = reader([11, 12]);
  const replay = reader([22, 21]);
  const a = namedStepSolids(first.kernel, "s_imported", [body, other]);
  const b = namedStepSolids(replay.kernel, "s_imported", [body, other]);
  expect(a[0]?.names).toEqual(b[0]?.names.toReversed());
  expect(a[1]?.names).toEqual(b[1]?.names.toReversed());
  expect(a[0]?.names.flat().every(isFaceName)).toBe(true);
  expect(new Set(a.flatMap(({ names }) => names.flat())).size).toBe(4);
  expect(first.released).toEqual([11, 12, 11, 12]);
  expect(replay.released).toEqual([22, 21, 22, 21]);
});

test("identical faces have no name; a changed trim cannot inherit the old face's name", () => {
  const a = namedStepSolids(reader([11, 21, 12]).kernel, "s_imported", [body]);
  const b = namedStepSolids(reader([11, 21, 13]).kernel, "s_imported", [body]);
  expect(a[0]?.names.slice(0, 2)).toEqual([[], []]);
  expect(b[0]?.names.slice(0, 2)).toEqual([[], []]);
  expect(a[0]?.names[2]).toHaveLength(1);
  expect(b[0]?.names[2]).toHaveLength(1);
  expect(a[0]?.names[2]).not.toEqual(b[0]?.names[2]);
});

test("serialization and counting limits leave usable solids without names and release temporary faces", () => {
  const failed = reader([11], () => {
    throw new RangeError("Cannot serialize more");
  });
  expect(namedStepSolids(failed.kernel, "s_imported", [body])).toEqual([
    { shape: body, names: [], allowsUnnamed: true },
  ]);
  expect(failed.released).toEqual([11]);

  const large = reader(
    Array.from({ length: 10_001 }, () => 11),
    () => {
      throw new Error("Should not serialize after hitting the face limit");
    },
  );
  expect(namedStepSolids(large.kernel, "s_imported", [body, other]).map(({ names }) => names)).toEqual([[], []]);
  expect(large.released).toHaveLength(10_001);

  const bigFace = reader([11], () => new Uint8Array(64 * 1024 * 1024 + 1));
  expect(namedStepSolids(bigFace.kernel, "s_imported", [body, other]).map(({ names }) => names)).toEqual([[], []]);
  expect(bigFace.released).toEqual([11]);
});

test("an unexpected serialization fault releases both the temporary faces and the transferred solids", () => {
  const fault = new Error("Unexpected serialization fault");
  const broken = reader([11, 12], () => {
    throw fault;
  });
  expect(() => namedStepSolids(broken.kernel, "s_imported", [body, other])).toThrow(fault);
  expect(broken.released).toEqual([11, 12, body, other]);
});
