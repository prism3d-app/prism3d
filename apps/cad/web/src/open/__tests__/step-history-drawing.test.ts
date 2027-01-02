import { expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import { readPackage } from "../../package/package";
import { STEP_TYPES } from "../../step-types";
import type { Drawn } from "../drawing";
import { body, cut, designWith, newOpen, plate, profile, view } from "./cut-fixture";

function meshLevels(drawing: Drawn | undefined) {
  if (drawing?.status !== "ready") throw new Error("Expected an earlier drawing");
  return drawing.bodies.map(({ id, mesh }) => {
    if (!mesh) throw new Error("Expected a standalone mesh");
    const z = mesh.points.filter((_, at) => at % 3 === 2);
    return { id, levels: [...new Set(z)].sort((a, b) => a - b) };
  });
}

test("a history drawing uses the selected layer even when the same body ID is cut later", async () => {
  const source = designWith(profile("s_outline", 5, 5, 8, 6));
  source.steps.splice(2, 0, { ...plate, id: "s_skipped", enabled: false });
  const open = newOpen(source);
  try {
    await view(open, 1);
    expect(await open.run(cut("4 mm"))).toEqual({ ok: true, value: ["s_cutout"] });
    await view(open, 2);
    const current = open.shown.state;
    const published = open.drawing.bodies;
    expect(meshLevels(await open.drawAfterStep(2, "s_base"))).toEqual([]);
    const uncut = [{ id: body, levels: [0, 10] }];
    expect(meshLevels(await open.drawAfterStep(2, plate.id))).toEqual(uncut);
    expect(meshLevels(await open.drawAfterStep(2, "s_skipped"))).toEqual(uncut);
    expect(meshLevels(await open.drawAfterStep(2, "s_cutout"))).toEqual([{ id: body, levels: [0, 4, 10] }]);
    expect(await open.drawAfterStep(2, "s_unknown")).toBeUndefined();
    expect(open.shown.state).toBe(current);
    expect(open.drawing.bodies).toBe(published);
    const file = await open.pack();
    if (!file) throw new Error("Expected the current CAD file");
    const saved = await readPackage(file, STEP_TYPES);
    if (saved.status !== "ready") throw new Error(saved.status);
    expect(saved.design).toEqual(current.design);
    expect(saved.result?.bodies[0]?.mesh.points).toEqual(published[0]?.geometry.points);
  } finally {
    open.close();
  }
});

test("a failed rebuild cannot return earlier geometry from the last good build", async () => {
  const open = newOpen(designWith(profile("s_outline", 5, 5, 8, 6)));
  try {
    await view(open, 1);
    const request = open.drawAfterStep(1, plate.id);
    await open.run({ type: "step.change", step: plate.id, input: { ...plate.input, distance: "-2 mm" } });
    expect(await request).toBeUndefined();
    await waitFor(() => expect(open.shown.failures.has(plate.id)).toBe(true));
    expect(await open.drawAfterStep(1, plate.id)).toBeUndefined();
    expect(await open.drawAfterStep(2, plate.id)).toBeUndefined();
    await open.undo();
    await view(open, 3);
    expect(meshLevels(await open.drawAfterStep(3, plate.id))).toEqual([{ id: body, levels: [0, 10] }]);
  } finally {
    open.close();
  }
});
