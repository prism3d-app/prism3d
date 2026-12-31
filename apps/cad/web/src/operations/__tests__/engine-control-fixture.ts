import { Evaluator, type Job, type Recipe } from "@prism3d/cad-sdk";
import type { Adapter } from "@prism3d/cad-sdk/adapter";
import { decodeMesh } from "@prism3d/cad-sdk/analysis";
import { compareCandidate } from "@prism3d/cad-sdk/comparison";
import { meshFormat } from "@prism3d/cad-sdk/manifold";
import { digestOf } from "@prism3d/shared/cad/result";
import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { bodyId } from "@prism3d/shared/viewport";
import { EMPTY_DESIGN } from "../../design/design";
import { evaluationInput } from "../../design/evaluation";
import { StepTypes } from "../../design/step-types";
import { OpenDesign } from "../../open/open-design";
import { readPackage, writePackage } from "../../package/package";
import { compareDesignCandidate } from "../compare-design";

const step = "s_fixture";
const currentPins = { engine: "1".repeat(64), adapter: "2".repeat(64), extension: "3".repeat(64) };
const candidatePins = { engine: "4".repeat(64), adapter: "5".repeat(64), extension: "6".repeat(64) };
const operation = { operation: "fixture.cube", version: 1, inputs: ["fixture.size"], outputs: [meshFormat] };
const limits = { maxInputBytes: 64, maxOutputBytes: 256, maxWorkingBytes: 4096, timeoutMs: 2000 };

function cube(candidate: boolean) {
  const points = new Float32Array([0, 0, 0, 2, 0, 0, 2, 2, 0, 0, 2, 0, 0, 0, 2, 2, 0, 2, 2, 2, 2, 0, 2, 2]);
  const faces = [
    [0, 2, 1],
    [0, 3, 2],
    [4, 5, 6],
    [4, 6, 7],
    [0, 1, 5],
    [0, 5, 4],
    [1, 2, 6],
    [1, 6, 5],
    [2, 3, 7],
    [2, 7, 6],
    [3, 0, 4],
    [3, 4, 7],
  ];
  const triangles = new Uint32Array((candidate ? faces.reverse() : faces).flat());
  return { points, triangles };
}

function reply(job: Job, candidate: boolean) {
  const { points, triangles } = cube(candidate);
  const data = new Blob([new Uint32Array([8, 12]), points, triangles]);
  return {
    id: job.id,
    recipeSha256: job.recipeSha256,
    ok: true as const,
    outputs: job.recipe.outputs.map((port) => ({ ...port, data })),
  };
}

const alternative: Adapter = {
  description: { pins: candidatePins, operations: [operation] },
  requirements: () => ({ errorMm: 0, outputBytes: 256, workingBytes: 4096 }),
  open: () => ({ run: async (job) => reply(job, true), dispose() {} }),
};

async function adoptedRecipe() {
  const bytes = new TextEncoder().encode("2");
  const sha256 = digestOf(bytes);
  const files = new Map([[sha256, bytes]]);
  const sources = [new Blob([bytes])];
  const recipe: Recipe = {
    protocol: 1,
    operation: operation.operation,
    version: operation.version,
    pins: currentPins,
    parameters: {},
    toleranceMm: 0.01,
    inputs: [
      {
        id: "size",
        representation: "fixture.size",
        references: ["stock/ref"],
        space: "design",
        units: "mm",
        bytes: bytes.length,
        sha256,
      },
    ],
    outputs: [{ id: "body", representation: meshFormat }],
  };
  const json = JSON.stringify(recipe, null, 2);
  const evaluator = new Evaluator({ pins: currentPins, operations: [operation] }, limits, async (job) =>
    reply(job, false),
  );
  const adopted = await evaluator.evaluate(json, sources);
  if (!adopted.ok) throw new Error(adopted.reason);
  const input = evaluationInput(json, adopted.provenance, files);
  if (!input.ok) throw new Error("Could not prepare the adopted fixture recipe");
  return { files, sources, json, adopted, input: input.value };
}

function ready(design: OpenDesign) {
  return new Promise<void>((resolve) => {
    const update = () => {
      if (design.shown.view?.number !== design.shown.state.number) return;
      unwatch();
      resolve();
    };
    const unwatch = design.subscribe(update);
    update();
  });
}

async function savedRecipe(design: OpenDesign) {
  const file = await design.pack();
  const packed = file && (await readPackage(file, new StepTypes([])));
  if (packed?.status !== "ready") throw new Error("Could not read the fixture package");
  const digest = packed.design.steps[0]?.input["recipe"];
  const bytes = typeof digest === "string" ? packed.files.get(digest) : undefined;
  if (!bytes) throw new Error("Could not read the packed recipe");
  return { steps: packed.design.steps, digest, recipe: JSON.parse(new TextDecoder().decode(bytes)) as Recipe };
}

export async function fixtureDesign(runtime: BrowserRuntime) {
  const { adopted, files, sources, json, input } = await adoptedRecipe();
  const blob = await writePackage({
    design: {
      ...EMPTY_DESIGN,
      steps: [
        {
          id: step,
          type: "evaluation",
          version: 1,
          name: "Fixture cube",
          enabled: true,
          madeBy: "person",
          input: input.input,
        },
      ],
    },
    files: input.files,
  });
  if (!blob) throw new Error("Could not write the original design fixture");
  const design = new OpenDesign(
    "Saved fixture cube",
    blob,
    {},
    () => new Worker(new URL("./installed-comparison.worker.ts", import.meta.url), { type: "module" }),
  );
  runtime.openWork.hold(design);
  if (await design.opened) throw new Error("Could not reopen the original design fixture");
  await ready(design);
  let compareCalls = 0;
  return {
    design,
    originalIsCurrent: () => design.shown.state.design.steps[0]?.input["recipe"] === adopted.provenance.recipeSha256,
    savedRecipe: () => savedRecipe(design),
    compareCalls: () => compareCalls,
    async compare(lifetime: AbortSignal, signal: AbortSignal) {
      let output: Awaited<ReturnType<typeof preview>> | undefined;
      const report = await compareDesignCandidate(
        runtime,
        design,
        signal,
        {
          step,
          adopted,
          files,
          sources,
          json,
          required: [operation],
          resolve: () => ["stock/ref"],
          maxVolumeChangeMm3: 0.01,
        },
        {
          pins: candidatePins,
          lifetime,
          async compare(request, grant, cancel) {
            compareCalls++;
            const result = await compareCandidate(request, alternative, limits, grant, cancel);
            if (result.ok && !cancel.aborted && !grant.aborted)
              output = await preview(result.candidate.outputs[0]?.data);
            return result;
          },
        },
      );
      return report.ok && output ? { report, preview: output } : { report };
    },
  };
}

async function preview(blob: Blob | undefined) {
  if (!blob) return undefined;
  const decoded = decodeMesh(new Uint8Array(await blob.arrayBuffer()), 0);
  return [
    {
      id: bodyId("fixture-candidate"),
      geometry: { points: Float32Array.from(decoded.points.flat()), triangles: Uint32Array.from(decoded.indices) },
    },
  ];
}
