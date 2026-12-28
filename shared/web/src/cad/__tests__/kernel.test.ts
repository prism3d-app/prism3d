import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { drawShape, startKernel } from "../kernel";

test("the worker kernel draws each face of a box with two triangles, not six corner indices", async () => {
  const wasm = fileURLToPath(import.meta.resolve("occt-wasm/dist/occt-wasm.wasm"));
  using kernel = await startKernel(await Bun.file(wasm).arrayBuffer());
  const box = kernel.makeBox(10, 20, 30);
  try {
    const { mesh, faces } = drawShape(kernel, box, 0.01);
    expect(mesh.triangles.length).toBe(36);
    expect(faces.map(({ face }) => face).sort()).toEqual([0, 1, 2, 3, 4, 5]);
    expect(faces.map(({ first, count }) => [first, count])).toEqual([
      [0, 2],
      [2, 2],
      [4, 2],
      [6, 2],
      [8, 2],
      [10, 2],
    ]);
    expect(kernel.getVolume(box)).toBeCloseTo(6000, 6);
  } finally {
    kernel.release(box);
  }
});
