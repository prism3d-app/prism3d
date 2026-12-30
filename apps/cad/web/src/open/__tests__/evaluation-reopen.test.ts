import { expect, test } from "bun:test";
import { digestOf } from "@prism3d/shared/cad/result";
import { waitFor } from "@testing-library/dom";
import { OtherEngine } from "../../build/__tests__/steps";
import { buildStep, type Site } from "../../build/build-step";
import { StepFailure } from "../../build/failure";
import { EMPTY_DESIGN } from "../../design/design";
import { evaluationEnvelope, evaluationInput } from "../../design/evaluation";
import { StepTypes } from "../../design/step-types";
import { rectangle } from "../../engine/__tests__/model";
import type { Body } from "../../engine/engine";
import { encode, saved } from "../../package/__tests__/fixtures";
import { readPackage } from "../../package/package";
import { OpenDesign } from "../open-design";
import { LocalWorker } from "./workers";

const step = "s_eval";
const base = encode("8");
const first = encode("13");
const changed = encode("21");
const pinA = "a".repeat(64);
const pinB = "b".repeat(64);
const descriptor = (id: string, bytes: Uint8Array) => ({
  id,
  representation: "fixture.width",
  references: [`${id}/edge`],
  bytes: bytes.byteLength,
  sha256: digestOf(bytes),
});

function example(detail: Uint8Array, engine: string) {
  const recipe = {
    protocol: 1,
    pins: { engine, adapter: "c".repeat(64), extension: "d".repeat(64) },
    operation: "fixture.compose",
    version: 1,
    parameters: {},
    toleranceMm: 0.01,
    inputs: [
      {
        ...descriptor("detail", detail),
        space: "local",
        units: "mm",
        transform: [1, 0, 0, 40, 0, 1, 0, 0, 0, 0, 1, 0],
      },
      { ...descriptor("base", base), space: "design", units: "mm" },
    ],
    outputs: [
      { id: "base", representation: "fixture.prism" },
      { id: "detail", representation: "fixture.prism" },
    ],
  } as const;
  const original = `\n${JSON.stringify(recipe, null, 2)}\n`;
  const recipeSha256 = digestOf(encode(original));
  const sources = new Map([
    [digestOf(base), base],
    [digestOf(detail), detail],
  ]);
  const adopted = evaluationInput(original, { recipeSha256, recipe }, sources);
  if (!adopted.ok) throw new Error("Expected checked fixture input");
  return { original, recipe, recipeSha256, ...adopted.value };
}

function buildPrisms(item: ReturnType<typeof example>, sources: readonly string[], site: Site) {
  const byPort = new Map<string, Body>();
  for (const [index, operand] of item.recipe.inputs.entries()) {
    const bytes = site.attachment(sources[index] ?? "");
    if (!bytes || digestOf(bytes) !== operand.sha256) throw new Error("Wrong operand bytes");
    const width = Number(new TextDecoder().decode(bytes));
    const x = operand.space === "local" ? operand.transform[3] : 0;
    byPort.set(operand.id, site.engine.extrude(site.step, rectangle({ x, y: 0, z: 0, width, depth: 6 }), 2));
  }
  const bodies = new Map<string, Body>();
  for (const [index, { id }] of item.recipe.outputs.entries()) {
    const body = byPort.get(id);
    if (body === undefined) throw new Error(`No fixture output ${id}`);
    bodies.set(`${site.step}/${index + 1}`, body);
  }
  return { bodies };
}

/** Controlled exact-match caller, not a parser or a substitute geometry provider. */
function harness() {
  const a = example(first, pinA);
  const b = example(changed, pinB);
  const granted = new Set([pinA, pinB]);
  const ran: string[] = [];
  const accepted = new Map([a, b].map((item) => [item.original, item]));
  const evaluation = buildStep({
    ...evaluationEnvelope,
    run: ({ recipe, sources }, site) => {
      const raw = site.attachment(recipe);
      const item = raw && accepted.get(new TextDecoder().decode(raw));
      if (!item || !granted.has(item.recipe.pins.engine) || sources.join(",") !== item.input.sources.join(",")) {
        throw new StepFailure({ reason: "impossible", items: ["recipe"] });
      }
      ran.push(item.recipeSha256);
      return buildPrisms(item, sources, site);
    },
  });
  return { a, b, granted, ran, types: new StepTypes([evaluation]) };
}

function open(source: ConstructorParameters<typeof OpenDesign>[1], types = harness().types) {
  let started = 0;
  const design = new OpenDesign(
    "Fixture",
    source,
    {},
    () =>
      new LocalWorker({
        types,
        start: async () => {
          started += 1;
          return new OtherEngine();
        },
      }),
  );
  const built = () => waitFor(() => expect(design.shown.view?.number).toBe(design.shown.state.number));
  return { design, built, started: () => started };
}

async function read(blob: Blob | undefined, types: ReturnType<typeof harness>["types"]) {
  if (!blob) throw new Error("Expected a file");
  const file = await readPackage(blob, types);
  if (file.status !== "ready") throw new Error(file.status);
  return file;
}

function extents(file: Awaited<ReturnType<typeof read>>) {
  return file.result?.bodies.map(({ id, mesh }) => {
    const x = [...mesh.points].filter((_, index) => index % 3 === 0);
    return [id, Math.min(...x), Math.max(...x)];
  });
}

test("adopted source and exact recipe versions rebuild without a saved drawing", async () => {
  const { a, b, granted, ran, types } = harness();
  const { design, built } = open(EMPTY_DESIGN, types);
  try {
    await built();
    const add = { type: "step.add", id: step, step: "evaluation", name: "Composed body", input: a.input };
    expect(await design.run(add, a.files)).toEqual({ ok: true, value: [step] });
    await built();
    const before = await read(await design.pack(), types);
    expect(extents(before)).toEqual([
      ["s_eval/1", 0, 8],
      ["s_eval/2", 40, 53],
    ]);

    const replace = { type: "step.change", step, input: b.input };
    const wrong = new Map(b.files).set(digestOf(changed), first);
    expect(await design.run(replace, wrong)).toEqual({ ok: false, refusal: { code: "invalid", field: "files" } });
    expect(design.shown.state.design.steps[0]?.input).toEqual(a.input);
    expect(await design.run(replace, b.files)).toEqual({ ok: true, value: [] });
    await built();
    const after = await read(await design.pack(), types);
    expect(after.files).toEqual(b.files);
    expect(after.files.get(digestOf(base))).toEqual(before.files.get(digestOf(base)));
    expect(extents(after)).toEqual([
      ["s_eval/1", 0, 8],
      ["s_eval/2", 40, 61],
    ]);
    const noDrawing = await saved({ design: after.design, files: after.files });
    const reopened = open(noDrawing, types);
    try {
      expect((await read(noDrawing, types)).result).toBeUndefined();
      await reopened.built();
      const rebuilt = await read(await reopened.design.pack(), types);
      expect(extents(rebuilt)).toEqual(extents(after));
      expect(rebuilt.files.get(b.recipeSha256)).toEqual(encode(b.original));
    } finally {
      reopened.design.close();
    }

    granted.delete(pinA);
    design.undo();
    await waitFor(() => expect(design.shown.failures.get(step)).toEqual({ reason: "impossible", items: ["recipe"] }));
    const refused = await read(await design.pack(), types);
    expect(refused.design.steps[0]?.input).toEqual(a.input);
    expect(refused.files.get(a.recipeSha256)).toEqual(encode(a.original));
    expect(refused.isCurrent).toBe(false);
    expect(ran).toEqual([a.recipeSha256, b.recipeSha256, b.recipeSha256]);
  } finally {
    design.close();
  }
});

test("an unrecognized evaluator keeps the entire native design view only", async () => {
  const { a, types } = harness();
  const { design, built } = open(EMPTY_DESIGN, types);
  await built();
  await design.run(
    { type: "step.add", id: step, step: "evaluation", name: "Built in fixture", input: a.input },
    a.files,
  );
  await built();
  const file = await design.pack();
  design.close();
  if (!file) throw new Error("Expected a package");

  const unavailable = open(file, new StepTypes([]));
  try {
    expect(await unavailable.design.opened).toBeUndefined();
    expect(unavailable.design.shown).toMatchObject({
      unavailable: [step],
      view: { bodies: ["s_eval/1", "s_eval/2"] },
    });
    expect(await unavailable.design.run({ type: "design.units", units: "in" })).toEqual({
      ok: false,
      refusal: { code: "unavailable", steps: [step] },
    });
    expect(unavailable.started()).toBe(0);
    const again = await read(await unavailable.design.pack(), types);
    expect(again.files).toEqual(a.files);
    expect(again.design.units).toBe("mm");
  } finally {
    unavailable.design.close();
  }
});
