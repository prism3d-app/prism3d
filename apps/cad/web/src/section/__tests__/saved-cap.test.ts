import { expect, test } from "bun:test";
import { readSavedBodies } from "@prism3d/shared/cad";
import type { Vector } from "@prism3d/shared/viewport";
import { circle, engine, rectangle } from "../../engine/__tests__/model";
import { content, saved } from "../../package/__tests__/fixtures";
import { sectionCap } from "../cap";
import { coversXY, signedAreas, total } from "./geometry";

function tessellateDrilledPlate() {
  const stock = engine.extrude("s_stock", rectangle({ x: 0, y: 0, width: 20, depth: 20 }), 10);
  const left = engine.extrude("s_left", circle(6, 10, 3, -1), 12);
  const right = engine.extrude("s_right", circle(14, 10, 2, -1), 12);
  const partlyDrilled = engine.combine("cut", stock, left);
  const bodies = partlyDrilled.flatMap((body) => engine.combine("cut", body, right));
  try {
    const [body] = bodies;
    if (!body) throw new Error("Expected a drilled plate");
    return engine.draw(body, 0.005).mesh;
  } finally {
    for (const body of [stock, left, right, ...partlyDrilled, ...bodies]) engine.release(body);
  }
}

test("caps an oblique cut in a saved OCCT tessellation without recovering face topology", async () => {
  const mesh = tessellateDrilledPlate();
  const packageFile = await saved({
    ...content,
    result: { design: content.result.design, bodies: [{ id: "s_block/1", mesh }] },
  });
  const opened = await readSavedBodies(packageFile);
  if (opened.status !== "ready") throw new Error(`Expected a saved mesh, got ${opened.status}`);
  const [body] = opened.bodies;
  if (!body) throw new Error("Expected the saved drilled plate");

  const vertical = Math.sqrt(0.96);
  const normal: Vector = [0.2, 0, vertical];
  const cap = sectionCap(body.mesh, { normal, offset: 2 + 5 * vertical });
  if (!cap) throw new Error("Expected a cap from the saved plate");
  expect(total(signedAreas(cap.mesh, normal))).toBeCloseTo((400 - Math.PI * 13) / vertical, 0);
  expect(coversXY(cap.mesh, 6, 10)).toBe(false);
  expect(coversXY(cap.mesh, 14, 10)).toBe(false);
  expect(coversXY(cap.mesh, 10, 10)).toBe(true);
  expect(coversXY(cap.mesh, 2, 10)).toBe(true);
});
