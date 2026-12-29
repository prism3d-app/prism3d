import { expect, test } from "bun:test";
import type { Profile } from "../engine";
import { closestPlane, faceFrame } from "../face-frame";
import { find } from "../find";
import { circle, engine } from "./model";

test("a saved seed locates and orients a sketch on an oblique named face, including a normal offset", () => {
  const triangle: Profile = {
    plane: "xy",
    offset: 0,
    curves: [
      { kind: "line", item: "front", from: [0, 0], to: [12, 0] },
      { kind: "line", item: "slope", from: [12, 0], to: [0, 12] },
      { kind: "line", item: "left", from: [0, 12], to: [0, 0] },
    ],
  };
  const prism = engine.extrude("s_prism", triangle, 10);
  const found = find([engine.topology(prism)], { kind: "face", face: "s_prism/side/slope" });
  if (!found.ok) throw new Error("Expected the sloped face");
  const flat = engine.flatFace(prism, found.part.index);
  if (!flat) throw new Error("Expected a plane");
  // This saved seed projects +Y across, even though a normal more aligned with Y would pick XZ anew.
  const frame = faceFrame("yz", flat.normal, flat.point);
  if (!frame) throw new Error("Expected a sketch frame");
  const raised = engine.extrude("s_circle", { ...circle(2, 3, 2, 1), frame }, 4);
  const [x, y, z] = engine.centre(raised);
  // The face lies at X+Y=12. The circle is 2 mm along (-X,+Y), then 3 mm outward to its midplane.
  expect(x).toBeCloseTo(6 + 1 / Math.SQRT2, 6);
  expect(y).toBeCloseTo(6 + 5 / Math.SQRT2, 6);
  expect(z).toBeCloseTo(3, 6);
  expect(engine.volume(raised)).toBeCloseTo(16 * Math.PI, 6);
});

test("the orientation seed uses the closest axis to the face normal in either direction", () => {
  expect(closestPlane([0.2, -0.8, 0.6])).toBe("xz");
  expect(closestPlane([-0.8, 0.6, -0.2])).toBe("yz");
  expect(closestPlane([0.1, 0.2, -1])).toBe("xy");
  expect(closestPlane([1, 1, 1])).toBe("xy");
});
