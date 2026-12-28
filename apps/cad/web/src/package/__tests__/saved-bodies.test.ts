import { expect, test } from "bun:test";
import { PACKAGE_LIMITS, readSavedBodies } from "@prism3d/shared/cad";
import { digestOf, writeResult } from "@prism3d/shared/cad/result";
import { plate } from "../../design/__tests__/fixtures";
import { writeDesign } from "../../design/document";
import { content, digestOfDesign, encode, forged, pyramid, result, saved } from "./fixtures";

test("a mesh-only reader keeps every placed body, matching names by ID rather than order", async () => {
  const points = new Float32Array([50, 0, 0, 60, 0, 0, 50, 10, 0, 50, 0, 10]);
  const right = { id: "s_block/2", mesh: { points, triangles: pyramid.triangles } };
  const left = { id: "s_block/1", mesh: pyramid };
  const design = { ...plate, units: "in", bodies: [{ id: left.id, name: "Left" }] } as const;
  const shapes = { design: digestOfDesign(design), bodies: [right, left] };
  const file = await saved({ design, result: shapes });
  expect(await readSavedBodies(file)).toEqual({
    status: "ready",
    bodies: [
      { ...right, name: null },
      { ...left, name: "Left" },
    ],
  });
});

test("two bodies with the same shape share their mesh without losing their identities", async () => {
  const opened = await readSavedBodies(await saved());
  if (opened.status !== "ready") throw new Error(opened.status);
  expect(opened.bodies.map(({ id }) => id)).toEqual(["s_block/1", "s_block/2"]);
  expect(opened.bodies[0]?.mesh === opened.bodies[1]?.mesh).toBe(true);
});

test("a missing result and an empty build need a finished design, not an empty plate", async () => {
  const empty = await saved({ design: plate, result: { design: result.design, bodies: [] } });
  for (const file of [empty, await saved({ design: plate })]) {
    expect(await readSavedBodies(file)).toEqual({ status: "no-result" });
  }
});

test("even a valid result for a different version of the design is never returned", async () => {
  const file = await saved({ ...content, design: { ...plate, units: "in" } });
  expect(await readSavedBodies(file)).toEqual({ status: "out-of-date" });
});

test("a stale result is refused before expanding any of its meshes", async () => {
  const file = await forged({
    "design.json": writeDesign({ ...plate, units: "in" }),
    "result.json": writeResult(result).text,
  });
  expect(await readSavedBodies(file)).toEqual({ status: "out-of-date" });
});

function parts(design: string) {
  const { text, meshes } = writeResult({ ...result, design: digestOf(encode(design)) });
  return { "design.json": design, "result.json": text, ...Object.fromEntries(meshes) };
}

test("a newer design can still supply a matching version-one result, without guessing its body names", async () => {
  const design = JSON.stringify({ format: "prism3d.design", version: 2, bodies: "unknown" });
  const file = await forged({ ...parts(design), "extra.json": "{}" });
  const opened = await readSavedBodies(file);
  if (opened.status !== "ready") throw new Error(opened.status);
  expect(opened.bodies.map(({ name, mesh }) => [name, mesh])).toEqual([
    [null, pyramid],
    [null, pyramid],
  ]);
});

test("refuse a damaged design header, unknown v1 parts, unverified dependencies or a broken result", async () => {
  const design = writeDesign(plate);
  const valid = parts(design);
  const malformed = [
    { "design.json": "{" },
    { "design.json": "{}" },
    { "design.json": design.replace('"bodies": [', '"bodies": [{"id":"s_block/1","name":"Duplicate"},') },
    { "design.json": design.replace('"Plate"', '"  "') },
    { "design.json": design.replace('"bodies"', '"other"') },
    { "result.json": "{" },
    { "result.json": "{}" },
    { "unlisted.txt": "unexpected" },
    { "files/invalid": "unexpected" },
    { [`files/${"a".repeat(64)}`]: "bad" },
    { [`result/${"b".repeat(64)}`]: "bad" },
  ];
  for (const record of malformed) {
    const file = await forged({ ...valid, ...record });
    expect((await readSavedBodies(file)).status).toBe("damaged");
  }
  const missing = await forged({ "design.json": design, "result.json": valid["result.json"] });
  expect((await readSavedBodies(missing)).status).toBe("damaged");
  expect((await readSavedBodies(await forged({ "../external": "unsafe" }))).status).toBe("unsafe");
});

test("the mesh-only reader enforces the package, design and result limits independently", async () => {
  const file = await saved();
  for (const limit of [{ bytes: 100 }, { entries: 1 }, { result: 5 }, { design: 5 }]) {
    expect((await readSavedBodies(file, { ...PACKAGE_LIMITS, ...limit })).status).toBe("too-large");
  }
  const large = JSON.stringify({ format: "prism3d.design", version: 1, bodies: Array(10001).fill(null) });
  expect((await readSavedBodies(await forged({ "design.json": large }))).status).toBe("too-large");
});
