import { expect, test } from "bun:test";
import { PACKAGE_LIMITS } from "@prism3d/shared/cad";
import { digestOf } from "@prism3d/shared/cad/result";
import { EMPTY_DESIGN } from "../../design/design";
import { encode, saved } from "../../package/__tests__/fixtures";
import { STEP_TYPES } from "../../step-types";
import { loadDesign } from "../worker-recovery";

const bytes = encode("native source");
const digest = digestOf(bytes);
const original = () => saved({ design: EMPTY_DESIGN, files: new Map([[digest, bytes]]) });

test("a wrong recovery digest is refused, not replaced by a file from the original package", async () => {
  const sources = new Map([[digest, new Blob([encode("wrong bytes")])]]);
  expect(await loadDesign({ type: "read", file: await original(), sources }, STEP_TYPES)).toEqual({
    reason: "damaged",
  });
});

test("an empty checkpoint removes the previous attachments instead of reopening them", async () => {
  const file = await original();
  expect(await loadDesign({ type: "read", file, sources: new Map() }, STEP_TYPES)).toMatchObject({
    design: EMPTY_DESIGN,
    given: { files: new Map() },
  });
});

test("the recovery limits apply before materializing the sources", async () => {
  const make = (size: number, blob: Blob) =>
    new Map(Array.from({ length: size }, (_, i) => [i.toString(16).padStart(64, "0"), blob]));
  const chunk = new Blob([new Uint8Array(1024 * 1024)]);
  const pastByteLimit = Math.floor(PACKAGE_LIMITS.bytes / chunk.size) + 1;
  for (const sources of [make(1_001, new Blob()), make(pastByteLimit, chunk)]) {
    expect(await loadDesign({ type: "open", design: EMPTY_DESIGN, sources }, STEP_TYPES)).toEqual({
      reason: "too-large",
    });
  }
});
