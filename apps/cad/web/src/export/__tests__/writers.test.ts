import { describe, expect, test } from "bun:test";
import { Archive } from "@prism3d/shared/archive";
import { readStl } from "@prism3d/shared/stl";
import { readThreeMf } from "@prism3d/shared/three-mf";
import { scaled, welded } from "../mesh";
import { writeStl } from "../stl";
import { writeThreeMf } from "../three-mf";
import { box, cornersOf, measure } from "./fixtures";

const plate = welded(box([40, 20, 5]));
const post = welded(box([4, 4, 30], [50, 0, 0]));

async function stlOf(...meshes: Parameters<typeof writeStl>[0]) {
  const read = readStl(new Uint8Array(await writeStl(meshes).arrayBuffer()), 1000);
  if (read.status !== "ready") throw new Error(read.status);
  return read;
}

async function threeMfOf(...given: Parameters<typeof writeThreeMf>) {
  const read = await readThreeMf(await writeThreeMf(...given));
  if (read.status !== "ready") throw new Error(`${read.status} at ${read.at}`);
  return read;
}

describe("an STL file, read by Library's reader", () => {
  test("has the size and volume of the body", async () => {
    const { points, skipped } = await stlOf(plate);
    const { size, volume } = measure(points);
    expect(size).toEqual([40, 20, 5]);
    expect(volume).toBeCloseTo(4000, 3);
    expect(skipped).toBe(0);
  });

  test("holds every chosen body in one list", async () => {
    const { points } = await stlOf(plate, post);
    expect(points.length / 9).toBe(24);
    expect(measure(points).volume).toBeCloseTo(4000 + 480, 3);
  });

  test("in inches has the numbers of an inch file", async () => {
    const { points } = await stlOf(scaled(welded(box([25.4, 50.8, 76.2])), 1 / 25.4));
    const { size } = measure(points);
    expect(size.map((value) => Number(value.toFixed(5)))).toEqual([1, 2, 3]);
  });

  test("gives each triangle a normal that points outward", async () => {
    const bytes = new DataView(await writeStl([welded(box([1, 1, 1]))]).arrayBuffer());
    // The first face of the fixture is the bottom.
    expect([0, 4, 8].map((at) => bytes.getFloat32(84 + at, true))).toEqual([0, 0, -1]);
  });
});

describe("a 3MF file, read by Library's reader", () => {
  test("has one named object for each body, with its size and volume", async () => {
    const { items } = await threeMfOf(
      [
        { name: "Plate", mesh: plate },
        { name: "Post", mesh: post },
      ],
      "millimeter",
    );
    const parts = items.flatMap((item) => item.parts);
    expect(parts.map((part) => part.name)).toEqual(["Plate", "Post"]);
    const [first, second] = parts.map((part) => measure(cornersOf(part.mesh)));
    expect(first?.size).toEqual([40, 20, 5]);
    expect(first?.volume).toBeCloseTo(4000, 3);
    expect(second?.size).toEqual([4, 4, 30]);
    expect(second?.volume).toBeCloseTo(480, 3);
  });

  test("in inches says so, and reads back at the same size", async () => {
    const mesh = scaled(welded(box([25.4, 50.8, 76.2])), 1 / 25.4);
    const file = await writeThreeMf([{ name: "Block", mesh }], "inch");
    const archive = await Archive.open(file, { bytes: 1_000_000, entries: 10 });
    const model = new TextDecoder().decode(await archive.read("3D/3dmodel.model", 1_000_000));
    expect(/<model unit="([a-z]+)"/.exec(model)?.[1]).toBe("inch");
    const read = await readThreeMf(file);
    if (read.status !== "ready") throw new Error(read.status);
    const [part] = read.items.flatMap((item) => item.parts);
    const { size } = measure(cornersOf(part?.mesh ?? plate));
    expect(size.map((value) => Number(value.toFixed(3)))).toEqual([25.4, 50.8, 76.2]);
  });

  test("keeps what is known about the design, even with characters XML reserves", async () => {
    const metadata = new Map([
      ["Title", 'Case & <lid> "v2"\u0001'],
      ["Designer", "Ada"],
    ]);
    const { documents, items } = await threeMfOf([{ name: "A<B", mesh: plate }], "millimeter", metadata);
    const [document] = [...documents.values()];
    expect(document?.metadata.get("Title")).toBe('Case & <lid> "v2"');
    expect(document?.metadata.get("Designer")).toBe("Ada");
    expect(items[0]?.parts[0]?.name).toBe("A<B");
  });
});
