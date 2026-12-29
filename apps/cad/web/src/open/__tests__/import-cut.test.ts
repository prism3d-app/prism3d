import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { digestOf } from "@prism3d/shared/cad/result";
import { waitFor } from "@testing-library/dom";
import { EMPTY_DESIGN, type Step } from "../../design/design";
import { OcctEngine } from "../../engine/occt";
import { readPackage, writePackage } from "../../package/package";
import { STEP_TYPES } from "../../step-types";
import { OpenDesign } from "../open-design";
import { LocalWorker } from "./workers";

const attachment = Bun.file(
  new URL("../../../../../slicer/web/src/open/__tests__/fixtures/step/assembly.step", import.meta.url),
);
const wasm = Bun.file(fileURLToPath(import.meta.resolve("occt-wasm/dist/occt-wasm.wasm")));
const original = "s_source";
const first = `${original}/1`;
const second = `${original}/2`;
const drill: Step = {
  id: "s_drill",
  type: "sketch",
  version: 2,
  name: "Circular profile",
  madeBy: "person",
  enabled: true,
  input: { shape: "circle", plane: "xy", x: "45 mm", y: "10 mm", diameter: "4 mm" },
};

const open = (file: Blob) =>
  new OpenDesign(
    "Imported assembly",
    file,
    {},
    () => new LocalWorker({ start: async () => OcctEngine.start(await wasm.arrayBuffer()) }),
  );

async function current(opened: OpenDesign, number: number) {
  await waitFor(() =>
    expect(opened.shown).toMatchObject({
      view: { number, bodies: [first, second] },
      isBuilding: false,
      failures: new Map(),
    }),
  );
}

async function volume(opened: OpenDesign, number: number, body: string) {
  const measured = await opened.measure(number, [{ body, kind: "body", index: 0 }]);
  if (measured?.kind !== "body") throw new Error("Missing body measurement");
  return measured.volumeMm3;
}

test("a native Cut operates on a STEP assembly occurrence and rebuilds again from only the saved source", async () => {
  const bytes = await attachment.bytes();
  const digest = digestOf(bytes);
  const files = new Map([[digest, bytes]]);
  const source: Step = {
    id: original,
    type: "import",
    version: 1,
    name: "Original STEP",
    enabled: true,
    madeBy: "person",
    input: { file: digest },
  };
  const file = await writePackage({ design: { ...EMPTY_DESIGN, steps: [source, drill] }, files });
  if (!file) throw new Error("Missing source-only package");
  const opened = open(file);
  let reopened: OpenDesign | undefined;
  try {
    await current(opened, 1);
    expect(await volume(opened, 1, first)).toBeCloseTo(6000, 6);
    expect(await volume(opened, 1, second)).toBeCloseTo(6000, 6);
    expect(
      await opened.run({
        type: "step.add",
        step: "extrude",
        id: "s_hole",
        name: "Machined opening",
        input: { profile: { kind: "step", step: drill.id }, distance: "8 mm", target: { kind: "body", body: second } },
      }),
    ).toEqual({ ok: true, value: ["s_hole"] });
    await current(opened, 2);
    expect(await volume(opened, 2, first)).toBeCloseTo(6000, 6);
    expect(await volume(opened, 2, second)).toBeCloseTo(6000 - Math.PI * 4 * 8, 6);

    const saved = await opened.pack();
    if (!saved) throw new Error("Missing saved design");
    const result = await readPackage(saved, STEP_TYPES);
    if (result.status !== "ready") throw new Error(result.status);
    expect(result.files.get(digest)).toEqual(bytes);
    const withoutPreview = await writePackage({ design: result.design, files: result.files });
    if (!withoutPreview) throw new Error("Missing source-only package");
    const copy = open(withoutPreview);
    reopened = copy;
    await current(copy, 1);
    expect(await volume(copy, 1, first)).toBeCloseTo(6000, 6);
    expect(await volume(copy, 1, second)).toBeCloseTo(6000 - Math.PI * 4 * 8, 6);
  } finally {
    reopened?.close();
    opened.close();
  }
});
