import { expect, spyOn, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { readStepExchange, startKernel } from "@prism3d/shared/cad/kernel";
import { digestOf } from "@prism3d/shared/cad/result";
import { BooleanOp, OcctError, OcctErrorCode } from "occt-wasm";
import { StepTypes } from "../../design/step-types";
import { readPackage, writePackage } from "../../package/package";
import { readCadStep } from "../step";

const wasm = await Bun.file(fileURLToPath(import.meta.resolve("occt-wasm/dist/occt-wasm.wasm"))).arrayBuffer();

function fixture(name: string) {
  // These are the independent CADProps exports already exercised by the Slicer suite.
  return Bun.file(new URL(`../../../../../slicer/web/src/open/__tests__/fixtures/step/${name}.step`, import.meta.url));
}

test("the inch block has its physical dimensions in millimetres without tessellation", async () => {
  using kernel = await startKernel(wasm);
  spyOn(kernel, "meshShape").mockImplementation(() => {
    throw new Error("Solid measurements must not require a mesh");
  });
  const read = await readCadStep(fixture("inch-block"), async () => kernel);
  if (read.status !== "ready") throw new Error(read.status);
  expect(read.parts).toHaveLength(1);
  const [part] = read.parts;
  if (!part) throw new Error("Missing block");
  const { xmin, ymin, zmin, xmax, ymax, zmax } = part.boundsMm;
  expect([xmin, ymin, zmin]).toEqual([0, 0, 0]);
  expect(xmax).toBeCloseTo(25.4, 6);
  expect(ymax).toBeCloseTo(50.8, 6);
  expect(zmax).toBeCloseTo(76.2, 6);
});

test("the two named occurrences remain separate and keep their placement", async () => {
  using kernel = await startKernel(wasm);
  const read = await readCadStep(fixture("assembly"), async () => kernel);
  if (read.status !== "ready") throw new Error(read.status);
  expect(read.parts).toHaveLength(2);
  expect(read.parts).toEqual(
    expect.arrayContaining([
      { name: "Block 1", boundsMm: { xmin: 0, ymin: 0, zmin: 0, xmax: 10, ymax: 20, zmax: 30 } },
      { name: "Block 2", boundsMm: { xmin: 40, ymin: 0, zmin: 0, xmax: 50, ymax: 20, zmax: 30 } },
    ]),
  );
});

test("the exact STEP attachment reopens without a mesh and its placed solid can be cut", async () => {
  const original = fixture("assembly");
  const source = await original.bytes();
  const digest = digestOf(source);
  using kernel = await startKernel(wasm);
  const read = await readCadStep(original, async () => kernel);
  if (read.status !== "ready") throw new Error(read.status);
  // Only exercise the existing attachment mechanism; there is no STEP feature in the design yet.
  const design = { units: "mm", parameters: [], steps: [], bodies: [] } as const;
  const saved = await writePackage({ design, files: new Map([[digest, read.source]]) });
  if (!saved) throw new Error("The fixture should fit in a design package");
  const reopened = await readPackage(saved, new StepTypes([]));
  if (reopened.status !== "ready") throw new Error(reopened.status);
  expect(reopened.files.get(digest)).toEqual(source);
  expect(reopened.result).toBeUndefined();
  await cutReopened(reopened.files.get(digest));
});

async function cutReopened(bytes: Uint8Array | undefined) {
  if (!bytes) throw new Error("Missing STEP attachment");
  using kernel = await startKernel(wasm);
  const tool = kernel.translate(kernel.makeBox(2, 20, 30), 40, 0, 0);
  const volumes = new Map<string | null, number>();
  const status = await readStepExchange(new Blob([new Uint8Array(bytes)]), {}, (exchange) =>
    exchange.visitSolids(kernel, {
      solid(shape, name) {
        const cut = kernel.booleanOp(BooleanOp.Cut, [shape], [tool]).result;
        if (!kernel.isValid(cut)) return false;
        volumes.set(name, kernel.getVolume(cut));
        return true;
      },
    }),
  );
  expect(status).toBe("ready");
  expect(volumes.get("Block 1")).toBeCloseTo(6000, 6);
  expect(volumes.get("Block 2")).toBeCloseTo(4800, 6);
}

test("surface-only STEP is not reported as a damaged exchange", async () => {
  using kernel = await startKernel(wasm);
  const load = async () => kernel;
  expect(await readCadStep(fixture("open-surface"), load)).toEqual({ status: "no-solids" });
  expect(await readCadStep(new Blob(["ISO-10303-21;\nINVALID;\nEND-ISO-10303-21;"]), load)).toEqual({
    status: "damaged",
  });
});

test("byte capacity and external references are refused before starting the kernel", async () => {
  const noKernel = async (): Promise<never> => {
    throw new Error("Kernel must not load");
  };
  expect(await readCadStep(fixture("inch-block"), noKernel, { bytes: 100 })).toEqual({ status: "capacity" });
  const external = new Blob(["ISO-10303-21;\nREFERENCE;\nENDSEC;\nEND-ISO-10303-21;"]);
  expect(await readCadStep(external, noKernel)).toEqual({ status: "unsafe" });
});

test("an invalid solid refuses the whole assembly and identifies the affected occurrence", async () => {
  using kernel = await startKernel(wasm);
  const validate = kernel.isValid.bind(kernel);
  spyOn(kernel, "isValid").mockImplementation((shape) => kernel.getBoundingBox(shape).xmin < 40 && validate(shape));
  expect(await readCadStep(fixture("assembly"), async () => kernel)).toEqual({
    status: "invalid-solid",
    name: "Block 2",
    number: 2,
  });
});

test("kernel memory exhaustion while measuring a solid is capacity, not damaged geometry", async () => {
  using kernel = await startKernel(wasm);
  spyOn(kernel, "getBoundingBox").mockImplementation(() => {
    throw new OcctError("getBoundingBox", "test", OcctErrorCode.OutOfMemory);
  });
  expect(await readCadStep(fixture("inch-block"), async () => kernel)).toEqual({ status: "capacity" });
});

test("topology and occurrence caps count both instances and do not leak into the next read", async () => {
  using kernel = await startKernel(wasm);
  const earlier = kernel.makeBox(1, 2, 3);
  const load = async () => kernel;
  for (const limits of [{ solids: 1 }, { faces: 11 }, { occurrences: 2 }, { depth: 0 }]) {
    expect(await readCadStep(fixture("assembly"), load, limits)).toEqual({ status: "capacity" });
    expect(kernel.shapeCount).toBe(1);
  }
  expect(await readCadStep(fixture("assembly"), load)).toMatchObject({
    status: "ready",
    parts: [{ name: "Block 1" }, { name: "Block 2" }],
  });
  expect(kernel.shapeCount).toBe(1);
  expect(kernel.getVolume(earlier)).toBeCloseTo(6, 6);
});
