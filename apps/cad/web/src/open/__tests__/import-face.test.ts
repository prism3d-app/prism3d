import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { waitFor } from "@testing-library/dom";
import { find, referenceTo } from "../../engine/find";
import { OcctEngine } from "../../engine/occt";
import { readPackage, writePackage } from "../../package/package";
import { fixture } from "../../step/__tests__/fixtures";
import { STEP_TYPES } from "../../step-types";
import { OpenDesign } from "../open-design";
import { LocalWorker } from "./workers";

const wasm = Bun.file(fileURLToPath(import.meta.resolve("occt-wasm/dist/occt-wasm.wasm")));
const start = () => new LocalWorker({ start: async () => OcctEngine.start(await wasm.arrayBuffer()) });

async function built(open: OpenDesign, number: number) {
  await waitFor(
    () => expect(open.shown).toMatchObject({ isBuilding: false, failures: new Map(), view: { number } }),
    // A source-only reopen converts a real STEP assembly and replays the exact kernel operations.
    { timeout: 5_000 },
  );
}

function partsOf(open: OpenDesign) {
  return open.drawing.selection.models.map(({ parts }) => {
    if (!parts) throw new Error("Missing exact drawing topology");
    return parts;
  });
}

function secondTop(open: OpenDesign) {
  const parts = partsOf(open);
  const index = parts[1]?.forms.findIndex((form) => form.kind === "flat" && form.normal[2] > 0.9) ?? -1;
  const faces = parts.map(({ topology }) => topology);
  const picked = referenceTo(faces, "face", { body: 1, index });
  if (picked?.kind !== "face") throw new Error("The second top face did not get a persistent name");
  return { picked, faces };
}

async function sourceOnly(open: OpenDesign, original: Blob) {
  const packed = await open.pack();
  if (!packed) throw new Error("No saved package");
  const unpacked = await readPackage(packed, STEP_TYPES);
  if (unpacked.status !== "ready") throw new Error(unpacked.status);
  expect([...unpacked.files.values()]).toEqual([new Uint8Array(await original.arrayBuffer())]);
  const withoutDrawing = await writePackage({ design: unpacked.design, files: unpacked.files });
  if (!withoutDrawing) throw new Error("No source-only package");
  return withoutDrawing;
}

async function measureBody(open: OpenDesign, body: string) {
  const measured = await open.measure(open.shown.state.number, [{ body, kind: "body", index: 0 }]);
  if (measured?.kind !== "body") throw new Error("No rebuilt solid");
  return measured;
}

test("a sketch, its outward pad and its inward Cut on the second STEP occurrence replay from source bytes", async () => {
  const original = fixture("assembly");
  const opened = new OpenDesign("Assembly", { stepFile: original, sourceName: "Assembly.step" }, {}, start);
  let reopened: OpenDesign | undefined;
  try {
    expect(await opened.inspected).toMatchObject({ sizeMm: [50, 20, 30] });
    expect(opened.acceptStep()).toBe(true);
    await built(opened, 1);
    const { picked, faces } = secondTop(opened);
    // This identifier has to survive future releases, not only two reads by the same kernel.
    expect(picked.face.split("/").slice(1).join("/")).toBe("import/2_a2cfc0eed3e6e7634915159b7e2e");
    expect(faces[0]?.faces.some(({ names }) => names.includes(picked.face))).toBe(false);
    const input = {
      shape: "circle",
      plane: "xy",
      face: { kind: "face", face: picked.face },
      x: "45 mm",
      y: "10 mm",
      diameter: "4 mm",
    };
    expect(await opened.run({ type: "step.add", id: "s_face", step: "sketch", name: "Assembly pad", input })).toEqual({
      ok: true,
      value: ["s_face"],
    });
    await built(opened, 2);
    const [untouched, support] = opened.shown.view?.bodies ?? [];
    if (!untouched || !support) throw new Error("Missing STEP assembly bodies");
    expect(opened.shown.sketchFrames?.get("s_face")).toMatchObject({ origin: [0, 0, 30], support });
    const extrusion = { profile: { kind: "step", step: "s_face" }, distance: "8 mm" } as const;
    expect(
      await opened.run({
        type: "step.add",
        id: "s_pad1",
        step: "extrude",
        name: "Pad",
        input: extrusion,
      }),
    ).toEqual({ ok: true, value: ["s_pad1"] });
    await built(opened, 3);
    const cut = { ...extrusion, target: { kind: "body", body: support }, reverse: true } as const;
    expect(
      await opened.run({ type: "step.add", id: "s_cut1", step: "extrude", name: "Blind cut", input: cut }),
    ).toEqual({ ok: true, value: ["s_cut1"] });
    await built(opened, 4);

    reopened = new OpenDesign("Assembly", await sourceOnly(opened, original), {}, start);
    await built(reopened, 1);
    const after = partsOf(reopened).map(({ topology }) => topology);
    const found = find(after, picked);
    if (!found.ok || found.part.body !== 1) throw new Error("Support did not resolve to the second occurrence");
    expect(after[1]?.faces[found.part.index]?.centre).toEqual([45, 10, 30]);
    expect(reopened.shown.sketchFrames).toEqual(opened.shown.sketchFrames);
    const pad = await measureBody(reopened, "s_pad1/1");
    expect(pad.sizeMm).toEqual([4, 4, 8]);
    expect(pad.volumeMm3).toBeCloseTo(32 * Math.PI, 6);
    expect((await measureBody(reopened, untouched)).volumeMm3).toBeCloseTo(6000, 6);
    expect((await measureBody(reopened, support)).volumeMm3).toBeCloseTo(6000 - 32 * Math.PI, 6);
  } finally {
    reopened?.close();
    opened.close();
  }
});
