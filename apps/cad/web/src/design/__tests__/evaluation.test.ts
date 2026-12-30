import { expect, test } from "bun:test";
import { digestOf } from "@prism3d/shared/cad/result";
import { EMPTY_DESIGN, type Step } from "../design";
import { readDesign, writeDesign } from "../document";
import { evaluationEnvelope, evaluationInput } from "../evaluation";
import { StepTypes } from "../step-types";

const digest = "a".repeat(64);
const original = '{\r\n  "protocol" : 1\r\n}\n';
const bytes = new TextEncoder().encode(original);
const receipt = { recipeSha256: digestOf(bytes), recipe: { inputs: [] } };
const types = new StepTypes([]);

test("a checked recipe keeps the exact UTF-8 bytes, not reserialized JSON", () => {
  expect(evaluationInput(original, receipt, new Map())).toEqual({
    ok: true,
    value: { input: { recipe: receipt.recipeSha256, sources: [] }, files: new Map([[receipt.recipeSha256, bytes]]) },
  });
  const refusal = { ok: false, refusal: { code: "invalid", field: "input.recipe" } } as const;
  expect(evaluationInput(JSON.stringify(JSON.parse(original)), receipt, new Map())).toEqual(refusal);
  expect(evaluationInput("", receipt, new Map())).toEqual(refusal);
});

test("an oversized recipe or operand list is refused before retaining payloads", () => {
  const tooLarge = { ok: false, refusal: { code: "too-large" } } as const;
  expect(evaluationInput("x".repeat(65_537), receipt, new Map())).toEqual(tooLarge);
  expect(evaluationInput("é".repeat(32_769), receipt, new Map())).toEqual(tooLarge);
  const inputs = Array.from({ length: 65 }, () => ({ sha256: digest, bytes: 1 }));
  expect(evaluationInput(original, { ...receipt, recipe: { inputs } }, new Map())).toEqual(tooLarge);
});

test("wrong source counts and byte lengths do not produce a native edit", () => {
  const inputs = [{ sha256: digest, bytes: 1 }];
  const checked = { ...receipt, recipe: { inputs } };
  const refusal = { ok: false, refusal: { code: "invalid", field: "input.sources" } } as const;
  expect(evaluationInput(original, checked, new Map())).toEqual(refusal);
  expect(evaluationInput(original, checked, new Map([[digest, new Uint8Array(2)]]))).toEqual(refusal);
});

test("distinct operand occurrences keep their order, but repeated files are retained only once", () => {
  const other = "b".repeat(64);
  const files = new Map([
    [digest, new Uint8Array([1])],
    [other, new Uint8Array([2])],
  ]);
  const inputs = [other, digest, other].map((sha256) => ({ sha256, bytes: 1 }));
  expect(evaluationInput(original, { ...receipt, recipe: { inputs } }, files)).toEqual({
    ok: true,
    value: {
      input: { recipe: receipt.recipeSha256, sources: [other, digest, other] },
      files: new Map([...files, [receipt.recipeSha256, bytes]]),
    },
  });
});

const step: Step = {
  id: "s_eval",
  name: "Adopted result",
  enabled: true,
  madeBy: "person",
  type: evaluationEnvelope.type,
  version: 1,
  input: { recipe: digest, sources: [digest] },
};

test("a known envelope is checked even when its evaluator is unavailable", () => {
  const design = { ...EMPTY_DESIGN, steps: [step] };
  expect(readDesign(writeDesign(design), types)).toEqual({ status: "ready", design, unavailable: [step.id] });
  const bad = { ...step, input: { ...step.input, sources: ["not a digest"] } };
  expect(readDesign(writeDesign({ ...design, steps: [bad] }), types)).toEqual({
    status: "damaged",
    field: "steps.0.input.sources.0",
  });
  const future = { ...step, version: 2, input: { envelope: "different" } };
  const newer = { ...design, steps: [future] };
  expect(readDesign(writeDesign(newer), types)).toEqual({ status: "ready", design: newer, unavailable: [step.id] });
});
