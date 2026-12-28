import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Archive } from "@prism3d/shared/archive";
import { PACKAGE_LIMITS } from "@prism3d/shared/cad";
import { digestOf, pathOfMesh, writeResult } from "@prism3d/shared/cad/result";
import { plate, types } from "../../design/__tests__/fixtures";
import { apply } from "../../design/apply";
import { randomId } from "../../design/design";
import { writeDesign } from "../../design/document";
import { StepTypes } from "../../design/step-types";
import { readPackage, writePackage } from "../package";
import { content, font, forged, pyramid, result, saved, tampered } from "./fixtures";

const design = writeDesign(plate);
const hash = "a".repeat(64);
const open = (file: Blob) => readPackage(file, types);

test("the design survives running out of memory while reading its replaceable mesh", async () => {
  const file = await saved();
  const read = Archive.prototype.read;
  const memory = spyOn(Archive.prototype, "read").mockImplementation(function (this: Archive, path, limit) {
    if (path.startsWith("result/")) throw new RangeError("Insufficient memory");
    return read.call(this, path, limit);
  });
  try {
    expect(await open(file)).toMatchObject({ status: "ready", design: plate, result: undefined, isCurrent: false });
  } finally {
    memory.mockRestore();
  }
});

describe("a saved design", () => {
  test("opens with everything it was saved with", async () => {
    expect(await open(await saved())).toEqual({
      status: "ready",
      design: plate,
      unavailable: [],
      result,
      isCurrent: true,
      files: content.files,
    });
  });

  test("opens without a result or files", async () => {
    const opened = await open(await saved({ design: plate }));
    expect(opened).toMatchObject({ status: "ready", design: plate, result: undefined, isCurrent: false });
  });

  test("says when its result is from before the last change", async () => {
    const changed = apply(plate, { type: "design.units", units: "in" }, { types, by: "person", newId: randomId });
    if (!changed.ok) throw new Error("The units can always change");
    const opened = await open(await saved({ ...content, design: changed.value.design }));
    expect(opened).toMatchObject({ status: "ready", result, isCurrent: false });
  });

  test("keeps one copy of a shape that several bodies have", async () => {
    const archive = await Archive.open(await saved(), PACKAGE_LIMITS);
    expect(archive.paths.filter((path) => path.startsWith("result/"))).toHaveLength(1);
  });

  test("copies a shape once, however many bodies have it", () => {
    const readsWith = (bodies: number) => {
      let reads = 0;
      const mesh = {
        triangles: pyramid.triangles,
        get points() {
          reads += 1;
          return pyramid.points;
        },
      };
      writeResult({ design: hash, bodies: Array.from({ length: bodies }, (_, at) => ({ id: `s_block/${at}`, mesh })) });
      return reads;
    };
    expect(readsWith(50)).toBe(readsWith(1));
  });

  test("is byte for byte the same when saved again", async () => {
    expect(await (await saved()).arrayBuffer()).toEqual(await (await saved()).arrayBuffer());
  });

  test("shows its last result when a step is not available", async () => {
    const opened = await readPackage(await saved(), new StepTypes([]));
    expect(opened).toMatchObject({ status: "ready", design: plate, unavailable: ["s_outline", "s_block"], result });
  });

  test("from a newer Prism3D shows its last result, whatever else is in it", async () => {
    const archive = await Archive.open(await saved(), PACKAGE_LIMITS);
    const files = Object.fromEntries(
      await Promise.all(archive.paths.map(async (path) => [path, await archive.read(path)] as const)),
    );
    const newer = await forged({
      ...files,
      "design.json": design.replace('"version": 1', '"version": 2'),
      "history.json": "{}",
    });
    // Its result is of the design before the version was changed.
    expect(await open(newer)).toEqual({ status: "newer", version: 2, result, isCurrent: false });
  });

  test("from a newer Prism3D says when its result is current", async () => {
    const newer = design.replace('"version": 1', '"version": 2');
    const file = await forged({
      "design.json": newer,
      "result.json": JSON.stringify({ version: 1, design: digestOf(new TextEncoder().encode(newer)), bodies: [] }),
    });
    expect(await open(file)).toMatchObject({ status: "newer", isCurrent: true });
  });
});

describe("over plain HTTP, where the browser has no SHA-256 or random UUID of its own", () => {
  const missing = ["subtle", "randomUUID"] as const;
  beforeEach(() => {
    for (const name of missing) Object.defineProperty(crypto, name, { value: undefined, configurable: true });
  });
  afterEach(() => {
    for (const name of missing) Reflect.deleteProperty(crypto, name);
  });

  test("a design can be changed, saved and opened", async () => {
    const add = { type: "parameter.add", name: "gap", kind: "length", value: "1 mm" };
    const changed = apply(plate, add, { types, by: "person", newId: randomId });
    if (!changed.ok) throw new Error(changed.refusal.code);
    const { design } = changed.value;
    expect(crypto.subtle).toBeUndefined();
    expect(await open(await saved({ ...content, design }))).toMatchObject({ status: "ready", design });
  });
});

describe("a package that is refused", () => {
  const cases: readonly [string, () => Promise<Blob>, object][] = [
    ["is not a ZIP", async () => new Blob(["solid cube"]), { status: "damaged", at: "" }],
    ["is empty", async () => new Blob([]), { status: "damaged", at: "" }],
    ["is cut short", async () => (await saved()).slice(0, -40), { status: "damaged", at: "" }],
    ["has no design", () => forged({ "model.txt": "hello" }), { status: "not-a-design" }],
    ["has a design that is not JSON", () => forged({ "design.json": "hello" }), { status: "not-a-design" }],
    [
      "has a design that is not text",
      () => forged({ "design.json": new Uint8Array([0xff, 0xfe]) }),
      { status: "not-a-design" },
    ],
    [
      "has a design with something wrong in it",
      () => forged({ "design.json": design.replace('"mm"', '"miles"') }),
      { status: "damaged", at: "design.json", field: "units" },
    ],
    [
      "holds a file it should not",
      () => forged({ "design.json": design, "run.js": "" }),
      { status: "damaged", at: "run.js" },
    ],
    [
      "holds a file whose name is not a digest",
      () => forged({ "design.json": design, "files/font.ttf": font }),
      { status: "damaged", at: "files/font.ttf" },
    ],
    [
      "holds a file that is not the one it is named after",
      () => forged({ "design.json": design, [`files/${hash}`]: font }),
      { status: "damaged", at: `files/${hash}` },
    ],
    [
      "points outside itself",
      () => forged({ "design.json": design, "../design.json": design }),
      { status: "damaged", at: "" },
    ],
  ];
  test.each(cases)("%s", async (_name, file, expected) => {
    expect(await open(await file())).toEqual(expected as never);
  });

  test("has a file that no longer matches its checksum", async () => {
    const bad = await tampered(await saved(), "file", "design.json", (at) => at.setUint8(60, at.getUint8(60) ^ 1));
    expect(await open(bad)).toEqual({ status: "damaged", at: "design.json" });
  });

  test("has a checksum that is wrong wherever it is written", async () => {
    const wrong = (offset: number) => (at: DataView) => at.setUint32(offset, 1, true);
    const half = await tampered(await saved(), "listing", "design.json", wrong(16));
    expect(await open(await tampered(half, "file", "design.json", wrong(14)))).toMatchObject({ status: "damaged" });
  });

  const lies = { smaller: 10, larger: 1_000_000 };
  test.each(Object.entries(lies))("says a file is %s than it is", async (_name, size) => {
    const lie = (offset: number) => (at: DataView) => at.setUint32(offset, size, true);
    const half = await tampered(await saved(), "listing", "design.json", lie(24));
    expect(await open(half)).toMatchObject({ status: "damaged" });
    expect(await open(await tampered(half, "file", "design.json", lie(22)))).toMatchObject({ status: "damaged" });
  });

  test("lists one file twice", async () => {
    const twice = await forged({ "design.json": design, "design.jsoN": design });
    const listed = await tampered(twice, "listing", "design.jsoN", (at) => at.setUint8(56, "n".charCodeAt(0)));
    const both = await tampered(listed, "file", "design.jsoN", (at) => at.setUint8(40, "n".charCodeAt(0)));
    expect(await open(both)).toMatchObject({ status: "damaged" });
  });
});

describe("a limit", () => {
  const cases = [
    ["the whole file", { bytes: 100 }],
    ["everything in it once expanded", { bytes: 3_000 }],
    ["the number of files", { entries: 2 }],
    ["the design", { design: 10 }],
  ] as const;
  test.each(cases)("on %s is kept when opening and when saving", async (_name, limit) => {
    const limits = { ...PACKAGE_LIMITS, ...limit };
    const large = { ...content, files: new Map([[hash, new Uint8Array(5_000)]]) };
    expect(await readPackage(await saved(large), types, limits)).toEqual({ status: "too-large" });
    expect(await writePackage(large, limits)).toBeUndefined();
  });

  test("counts what the package itself adds to its files", async () => {
    const small = { ...content, design: { ...plate, parameters: [], steps: [], bodies: [] }, result: undefined };
    const file = await saved(small);
    const expanded = writeDesign(small.design).length + font.length;
    expect(file.size).toBeGreaterThan(expanded);
    const limits = { ...PACKAGE_LIMITS, bytes: expanded };
    expect(await readPackage(file, types, limits)).toEqual({ status: "too-large" });
    expect(await writePackage(small, limits)).toBeUndefined();
  });

  test("on the result leaves it out when opening", async () => {
    const limits = { ...PACKAGE_LIMITS, result: 10 };
    expect(await readPackage(await saved(), types, limits)).toMatchObject({ status: "ready", result: undefined });
    expect(await writePackage(content, limits)).toBeUndefined();
  });

  test("lets a file be saved only under the digest of its bytes", async () => {
    const opened = await open(await saved({ design: plate, files: new Map([[hash, font]]) }));
    expect(opened).toMatchObject({ files: new Map([[digestOf(font), font]]) });
  });
});

describe("a result that cannot be used is left out, and the design still opens", () => {
  const bytes = new Uint8Array(96);
  bytes.set(new Uint8Array(pyramid.points.buffer));
  bytes.set(new Uint8Array(pyramid.triangles.buffer), 48);
  const body = { id: "s_block/1", points: 4, triangles: 4, mesh: digestOf(bytes) };
  const file = (bodies: readonly unknown[], mesh: Uint8Array = bytes, more: object = {}) =>
    forged({
      "design.json": design,
      "result.json": JSON.stringify({ version: 1, design: hash, bodies, ...more }),
      [pathOfMesh(digestOf(bytes))]: mesh,
    });

  test("but this one can be", async () => {
    expect(await open(await file([body]))).toMatchObject({ result: { bodies: [{ id: "s_block/1", mesh: pyramid }] } });
  });

  test("reads a mesh once, however many bodies name it", async () => {
    const opened = await open(await file([body, { ...body, id: "s_block/2" }]));
    if (opened.status !== "ready") throw new Error(opened.status);
    const [first, second] = opened.result?.bodies ?? [];
    expect(first?.mesh.points).toBeDefined();
    expect(second?.mesh).toBe(first?.mesh as never);
  });

  const altered = (at: number, value: number, kind: "point" | "corner") => {
    const copy = bytes.slice();
    const view = new DataView(copy.buffer);
    if (kind === "point") view.setFloat32(at, value, true);
    else view.setUint32(at, value, true);
    const mesh = digestOf(copy);
    return forged({
      "design.json": design,
      "result.json": JSON.stringify({ version: 1, design: hash, bodies: [{ ...body, mesh }] }),
      [pathOfMesh(mesh)]: copy,
    });
  };
  const cases: readonly [string, () => Promise<Blob>][] = [
    ["not JSON", () => forged({ "design.json": design, "result.json": "{" })],
    ["from a newer version", () => file([body], bytes, { version: 2 })],
    ["with a body listed twice", () => file([body, body])],
    ["with a body that is not one", () => file([{ ...body, id: "lid" }])],
    ["with more points than the mesh has", () => file([{ ...body, points: 5 }])],
    ["with two sizes for one mesh", () => file([body, { ...body, id: "s_block/2", points: 5, triangles: 3 }])],
    ["with a mesh that is missing", () => file([{ ...body, mesh: hash }])],
    [
      "with a mesh that is not the one named",
      () => {
        const taller = bytes.slice();
        new DataView(taller.buffer).setFloat32(44, 20, true);
        return file([body], taller);
      },
    ],
    ["with a point that is nowhere", () => altered(0, Number.NaN, "point")],
    ["with a corner that is not a point", () => altered(48, 4, "corner")],
  ];
  test.each(cases)("%s", async (_name, make) => {
    expect(await open(await make())).toMatchObject({ status: "ready", design: plate, result: undefined });
  });
});

test("an error that is not about the file is not blamed on it", async () => {
  const broken = {
    find: () => {
      throw new RangeError("bug");
    },
  } as unknown as StepTypes;
  expect(readPackage(await saved(), broken)).rejects.toThrow(RangeError);
});
