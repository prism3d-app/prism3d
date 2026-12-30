import { expect, test } from "bun:test";
import { Archive, writeArchive } from "@prism3d/shared/archive";
import { PACKAGE_LIMITS } from "@prism3d/shared/cad";
import { digestOf } from "@prism3d/shared/cad/result";
import {
  MANUFACTURING_INDEX,
  MAX_MANUFACTURING_INDEX_BYTES,
  type ManufacturingExpectation,
  manufacturingMeshPath,
  manufacturingParts,
  readManufacturingReceipt,
} from "../manufacturing";
import type { ManufacturingReceipt, ReceiptPart } from "../manufacturing-index";
import { encode } from "./fixtures";

const meshA = new Uint8Array([13, 11, 7]);
const meshB = new Uint8Array([5, 3, 2]);
const recipeA = digestOf(encode('\n{ "fixture": "exact base recipe" }\n'));
const recipeB = digestOf(encode('\n{ "fixture": "exact figure recipe" }\n'));
const header = {
  version: 1,
  design: digestOf(encode("original design bytes")),
  plan: digestOf(encode("independent plan including required tolerances")),
  validator: digestOf(encode("exact fixture validator identity")),
  surfaceToleranceMm: 0.04,
} as const;
const bounds = {
  name: "seat",
  mouth: [0, 0, 0],
  inward: [0, 0, 1],
  depthMm: 3,
  diameterMm: 6,
  toleranceMm: 0.05,
  measuredDiameterMm: 6.01,
  errorMm: 0.001,
  limitingFace: 2,
} as const;

function part(id: string, recipe: string, mesh: Uint8Array): ReceiptPart {
  return {
    id,
    recipe,
    invocation: `invocation/${id}`,
    sha256: digestOf(mesh),
    bytes: mesh.byteLength,
    pose: [
      [0, 0, 0],
      [3, 0, 0],
      [0, 4, 0],
    ],
    representation: "mesh.xyz32.tri32.v1",
    space: "design",
    units: "mm",
    surfaceErrorMm: 0.01,
    volumeMm3: 42,
    volumeErrorMm3: 0.03,
    opening: null,
  };
}

const base = part("base", recipeA, meshA);
const figure = part("figure", recipeB, meshB);
const joined = { ...header, mode: "joined", parts: [base] } as const satisfies ManufacturingReceipt;
const detachable = {
  ...header,
  mode: "detachable",
  parts: [
    { ...figure, opening: bounds },
    { ...base, opening: { ...bounds, inward: [0, 0, -1] } },
  ],
} as const satisfies ManufacturingReceipt;

const expectedPair = {
  ...header,
  outputs: new Map([
    ["base", { recipe: recipeA, sha256: base.sha256 }],
    ["figure", { recipe: recipeB, sha256: figure.sha256 }],
  ]),
};
const expectedSingle = { ...header, outputs: new Map([["base", { recipe: recipeA, sha256: base.sha256 }]]) };
const pair = () =>
  new Map([
    ["base", meshA.slice()],
    ["figure", meshB.slice()],
  ]);

async function cold(files: ReadonlyMap<string, Uint8Array>, expected: ManufacturingExpectation) {
  const zip = await writeArchive(files);
  const archive = await Archive.open(zip, PACKAGE_LIMITS);
  return readManufacturingReceipt(expected, (path, max) =>
    archive.has(path) ? archive.read(path, max) : Promise.resolve(undefined),
  );
}

function materialize(receipt = detachable) {
  const files = manufacturingParts(expectedPair, receipt, pair());
  if (!files) throw new Error("Expected fixture receipt");
  return files;
}

test("an engine-free receiver gets exactly the named joined body without any preview", async () => {
  const input = meshA.slice();
  const files = manufacturingParts(expectedSingle, joined, new Map([["base", input]]));
  if (!files) throw new Error("Expected fixture receipt");
  input.fill(0);
  expect([...files.keys()]).toEqual([manufacturingMeshPath(base.sha256), MANUFACTURING_INDEX]);
  expect(await cold(files, expectedSingle)).toEqual({
    status: "consistent",
    receipt: joined,
    outputs: new Map([["base", meshA]]),
  });
});

test("two detachable parts bind by ID even if the receipt and plan enumerate them differently", async () => {
  expect(await cold(materialize(), expectedPair)).toEqual({
    status: "consistent",
    receipt: detachable,
    outputs: pair(),
  });
});

test("the receipt is stale against a different source, plan, validator, or required output", async () => {
  const files = materialize();
  const changed = digestOf(encode("newer candidate"));
  const different = [
    { ...expectedPair, design: changed },
    { ...expectedPair, plan: changed },
    { ...expectedPair, validator: changed },
    { ...expectedPair, surfaceToleranceMm: 0.02 },
    expectedSingle,
    {
      ...expectedPair,
      outputs: new Map([
        ["base", { recipe: recipeB, sha256: base.sha256 }],
        ["figure", { recipe: recipeA, sha256: figure.sha256 }],
      ]),
    },
    {
      ...expectedPair,
      outputs: new Map([
        ["base", { recipe: recipeA, sha256: figure.sha256 }],
        ["figure", { recipe: recipeB, sha256: base.sha256 }],
      ]),
    },
  ];
  for (const expected of different) {
    expect(await cold(files, expected)).toEqual({ status: "stale" });
    expect(manufacturingParts(expected, detachable, pair())).toBeUndefined();
  }
});

test("a coarse, missing, duplicate or extra output is not a complete receipt", async () => {
  const admission = pair();
  expect(manufacturingParts(expectedPair, detachable, new Map([["base", meshA]]))).toBeUndefined();
  expect(manufacturingParts(expectedPair, detachable, admission.set("cutter", meshA))).toBeUndefined();
  expect(manufacturingParts(expectedPair, detachable, pair().set("figure", meshA))).toBeUndefined();
  const invalid = [
    { ...detachable, parts: [detachable.parts[0], detachable.parts[0]] },
    { ...detachable, parts: [detachable.parts[0]] },
    { ...detachable, parts: [{ ...detachable.parts[0], surfaceErrorMm: 0.05 }, detachable.parts[1]] },
    { ...detachable, parts: [{ ...detachable.parts[0], opening: null }, detachable.parts[1]] },
  ] satisfies ManufacturingReceipt[];
  for (const receipt of invalid) {
    expect(manufacturingParts(expectedPair, receipt, pair())).toBeUndefined();
    const files = materialize().set(MANUFACTURING_INDEX, encode(JSON.stringify(receipt)));
    expect(await cold(files, expectedPair)).toEqual({ status: "damaged" });
  }
});

test("lost or corrupt geometry never leaks the other valid output", async () => {
  const files = materialize();
  const path = manufacturingMeshPath(base.sha256);
  files.delete(path);
  expect(await cold(files, expectedPair)).toEqual({ status: "damaged" });
  files.set(path, meshB);
  expect(await cold(files, expectedPair)).toEqual({ status: "damaged" });
  files.delete(MANUFACTURING_INDEX);
  files.set("result.json", encode("{}"));
  expect(await cold(files, expectedPair)).toEqual({ status: "missing" });
});

test("the raw receipt index is bounded and must be valid UTF-8 JSON", async () => {
  for (const bytes of [
    encode("not a manifest"),
    new Uint8Array([0xff]),
    new Uint8Array(MAX_MANUFACTURING_INDEX_BYTES + 1),
  ]) {
    const read = await readManufacturingReceipt(expectedPair, async (path) => {
      expect(path).toBe(MANUFACTURING_INDEX);
      return bytes;
    });
    expect(read).toEqual({ status: "damaged" });
  }
});
