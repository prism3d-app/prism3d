import { expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import type { FaceExtrudeInput } from "../../build/face-end";
import { depthToFace } from "../../build/face-end";
import { EMPTY_DESIGN, type Step } from "../../design/design";
import { readStepInput } from "../../design/step-types";
import { engine } from "../../engine/__tests__/model";
import { readPackage } from "../../package/package";
import { STEP_TYPES } from "../../step-types";
import { OpenDesign } from "../open-design";
import { LocalWorker } from "./workers";

const stock: Step = {
  id: "s_stock",
  type: "sketch",
  version: 2,
  name: "Stock",
  enabled: true,
  madeBy: "person",
  input: { shape: "rectangle", plane: "xy", x: "0 mm", y: "0 mm", width: "10 mm", height: "8 mm" },
};
const solid: Step = {
  ...stock,
  id: "s_solid",
  type: "extrude",
  version: 1,
  name: "Stock solid",
  input: { profile: { kind: "step", step: stock.id }, distance: "6 mm" },
};
const outside: Step = {
  ...stock,
  id: "s_outside",
  name: "Separate profile",
  input: { ...stock.input, x: "20 mm", width: "3 mm", height: "4 mm" },
};
const input: FaceExtrudeInput = {
  profile: { kind: "step", step: outside.id },
  end: "face",
  endFace: { kind: "face", face: "s_solid/end" },
};
const add = { type: "step.add", step: "extrude", id: "s_face", name: "Up to face", input };
const saved = { ...EMPTY_DESIGN, steps: [stock, solid, outside] };
const opening = (source: Blob | typeof saved = saved) =>
  new OpenDesign("Stop face", source, {}, () => new LocalWorker({ start: async () => engine }));

test("the new schema refuses simultaneous depth, through, and face inputs", () => {
  const type = STEP_TYPES.latest("extrude");
  if (!type) throw new Error("Expected the latest Extrude schema");
  for (const [given, field] of [
    [{ ...input, endFace: undefined }, "input.endFace"],
    [{ ...input, distance: "2 mm" }, "input.distance"],
    [{ ...input, end: "through" }, "input.endFace"],
    [{ ...input, reverse: true }, "input.reverse"],
  ] as const)
    expect(readStepInput(type, given)).toEqual({ ok: false, field });
});

test("the end-plane computation respects a moved sketch and either outward normal", () => {
  const profile = { plane: "yz", offset: 2, curves: [] } as const;
  expect(depthToFace(profile, { point: [11, 7, -9], normal: [-1, 0, 0] }, false)).toBe(9);
  expect(depthToFace(profile, { point: [-7, 5, 20], normal: [1, 0, 0] }, true)).toBe(9);
  expect(() => depthToFace(profile, undefined, false)).toThrow("extrude-end-face");
});

async function measure(model: OpenDesign, number: number, id = "s_face/1") {
  await waitFor(() => expect(model.shown.view?.number).toBe(number));
  const result = await model.measure(number, [{ body: id, kind: "body", index: 0 }]);
  if (result?.kind !== "body") throw new Error("Expected the built solid");
  return result;
}

test("previews an exact named end face and reopens against the bodies before the saved step", async () => {
  const model = opening();
  try {
    await measure(model, 1, "s_solid/1");
    const shown = model.drawing.bodies;
    const picking = await model.prepareExtrudeFace(1);
    expect(picking).toMatchObject({ status: "ready", bodies: [{ id: "s_solid/1" }] });
    expect(await model.previewExtrudeFace(1, input)).toMatchObject({
      status: "ready",
      depth: 6,
      drawing: { status: "ready", bodies: [{ id: "s_preview/1" }] },
    });
    for (const [face, reason] of [
      ["s_solid/start", "not-ahead"],
      ["s_solid/side/left", "not-parallel"],
      ["s_solid/lost", "missing"],
    ] as const) {
      expect(await model.previewExtrudeFace(1, { ...input, endFace: { kind: "face", face } })).toEqual({
        status: "refused",
        reason,
      });
    }
    expect(model.drawing.bodies).toBe(shown);
    expect(await model.run(add)).toMatchObject({ ok: true });
    await measure(model, 2);
    expect(await model.prepareExtrudeFace(1)).toBeUndefined();
    expect(await model.prepareExtrudeFace(2, add.id)).toMatchObject({
      status: "ready",
      bodies: [{ id: "s_solid/1" }],
    });
    expect(await model.previewExtrudeFace(2, input, add.id)).toMatchObject({ status: "ready", depth: 6 });
    expect(await model.prepareExtrudeFace(2, stock.id)).toBeUndefined();
  } finally {
    model.close();
  }
});

test("undo after a failed rebuild restores the last published end-face preview site", async () => {
  const model = opening();
  try {
    await measure(model, 1, "s_solid/1");
    expect(await model.run(add)).toMatchObject({ ok: true });
    await measure(model, 2);
    const original = model.drawing.bodies;
    expect(
      await model.run({
        type: "group",
        commands: [
          { type: "step.change", step: solid.id, input: { ...solid.input, distance: "10 mm" } },
          {
            type: "step.change",
            step: add.id,
            input: { ...input, endFace: { kind: "face", face: "s_solid/start" } },
          },
        ],
      }),
    ).toMatchObject({ ok: true });
    await waitFor(() => expect(model.shown.failures.has(add.id)).toBe(true));
    expect(model.drawing.bodies).toBe(original);
    expect(await model.previewExtrudeFace(3, input, add.id)).toMatchObject({ status: "ready", depth: 10 });
    model.undo();
    await measure(model, 4);
    expect(await model.previewExtrudeFace(4, input, add.id)).toMatchObject({ status: "ready", depth: 6 });
  } finally {
    model.close();
  }
});

test("rebuilds to the named plane as it moves even when the profile is outside the face boundary", async () => {
  const model = opening();
  try {
    await measure(model, 1, "s_solid/1");
    expect(await model.run(add)).toEqual({ ok: true, value: ["s_face"] });
    expect((await measure(model, 2)).volumeMm3).toBeCloseTo(72);
    await model.run({ type: "step.change", step: solid.id, input: { ...solid.input, distance: "9 mm" } });
    expect((await measure(model, 3)).volumeMm3).toBeCloseTo(108);
    model.undo();
    expect((await measure(model, 4)).volumeMm3).toBeCloseTo(72);
    const file = await model.pack();
    if (!file) throw new Error("Expected a CAD package");
    const packageRead = await readPackage(file, STEP_TYPES);
    if (packageRead.status !== "ready") throw new Error(packageRead.status);
    expect(packageRead.design.steps.at(-1)).toMatchObject({ id: "s_face", version: 6, input });
    const reopened = opening(file);
    try {
      expect((await measure(reopened, 1)).sizeMm).toEqual([3, 4, 6]);
    } finally {
      reopened.close();
    }
  } finally {
    model.close();
  }
});

test("reports a missing or unsuitable end face and leaves the last good drawing", async () => {
  const model = opening();
  try {
    await measure(model, 1, "s_solid/1");
    await model.run(add);
    await measure(model, 2);
    const drawing = model.drawing.bodies;
    for (const [face, issue] of [
      ["s_solid/start", { reason: "extrude-end-face", problem: "not-ahead" }],
      ["s_solid/side/left", { reason: "extrude-end-face", problem: "not-parallel" }],
      ["s_solid/lost", { reason: "missing" }],
    ] as const) {
      await model.run({ type: "step.change", step: "s_face", input: { ...input, endFace: { kind: "face", face } } });
      await waitFor(() => expect(model.shown.failures.get("s_face")).toEqual({ ...issue, field: "input.endFace" }));
      expect(model.drawing.bodies).toBe(drawing);
    }
  } finally {
    model.close();
  }
});

test("repairing an end face rejects past and tilted planes without changing the design", async () => {
  const model = opening();
  try {
    await model.run(add);
    await measure(model, 2);
    const last = model.drawing.bodies;
    const change = {
      type: "step.change",
      step: add.id,
      input: { ...input, endFace: { kind: "face", face: "s_solid/side/left" } },
    };
    expect(await model.run(change)).toMatchObject({ ok: true });
    await waitFor(() => expect(model.shown.repair).toEqual({ step: add.id, field: "input.endFace" }));
    expect(await model.prepareExtrudeFace(3)).toBeUndefined();
    expect(await model.prepareExtrudeFace(3, add.id)).toMatchObject({
      status: "ready",
      bodies: [{ id: "s_solid/1" }],
    });
    expect(await model.previewExtrudeFace(3, input, add.id)).toMatchObject({ status: "ready", depth: 6 });
    const packet = await model.prepareFaceRepair(3);
    if (packet?.status !== "ready") throw new Error("Expected the geometry before the failed step");
    expect(packet.bodies.map(({ id }) => id)).toEqual(["s_solid/1"]);
    const body = packet.bodies[0];
    if (!body?.parts) throw new Error("Expected the stock topology");
    const pick = (name: string) => {
      const index = body.parts?.topology.faces.findIndex(({ names }) => names.includes(name)) ?? -1;
      if (index < 0) throw new Error(`Expected ${name}`);
      return { body: body.id, index };
    };
    for (const face of ["s_solid/start", "s_solid/side/left"]) {
      expect(await model.replaceFace(3, pick(face))).toEqual({
        ok: false,
        refusal: { code: "invalid", field: "part" },
      });
      expect(model.shown.state.number).toBe(3);
      expect(model.drawing.bodies).toBe(last);
    }
    expect(await model.replaceFace(3, pick("s_solid/end"))).toMatchObject({ ok: true });
    expect((await measure(model, 4)).sizeMm).toEqual([3, 4, 6]);
    expect(model.shown.state.design.steps.at(-1)).toMatchObject({ id: add.id, input });
  } finally {
    model.close();
  }
});

test("a reversed cut from the stock cap uses the bottom plane and keeps the target’s identity", async () => {
  const onTop: Step = {
    ...outside,
    id: "s_hole",
    version: 3,
    input: {
      shape: "circle",
      plane: "xy",
      x: "5 mm",
      y: "4 mm",
      diameter: "4 mm",
      face: { kind: "face", face: "s_solid/end" },
    },
  };
  const model = opening({ ...saved, steps: [stock, solid, onTop] });
  const cut: FaceExtrudeInput = {
    end: "face",
    profile: { kind: "step", step: onTop.id },
    endFace: { kind: "face", face: "s_solid/start" },
    reverse: true,
    target: { kind: "body", body: "s_solid/1" },
  };
  try {
    await measure(model, 1, "s_solid/1");
    expect(await model.run({ ...add, input: cut })).toMatchObject({ ok: true });
    expect((await measure(model, 2, "s_solid/1")).volumeMm3).toBeCloseTo(480 - 24 * Math.PI);
    expect(model.shown.view?.bodies).toEqual(["s_solid/1"]);
    expect(await model.previewExtrudeFace(2, cut, add.id)).toMatchObject({
      status: "ready",
      depth: 6,
      drawing: { status: "ready", bodies: [{ id: "s_preview/1" }, { id: "s_preview/2" }] },
    });
    model.undo();
    expect((await measure(model, 3, "s_solid/1")).volumeMm3).toBeCloseTo(480);
  } finally {
    model.close();
  }
});
