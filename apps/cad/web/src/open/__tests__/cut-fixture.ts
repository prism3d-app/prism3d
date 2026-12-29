import { expect } from "bun:test";
import { waitFor } from "@testing-library/dom";
import { OtherEngine } from "../../build/__tests__/steps";
import type { CutInput } from "../../build/extrude";
import { EMPTY_DESIGN, type Step } from "../../design/design";
import { OpenDesign } from "../open-design";
import { LocalWorker } from "./workers";

export function profile(id: string, x: number, y: number, width: number, height: number): Step {
  return {
    id,
    type: "sketch",
    version: 2,
    name: id,
    enabled: true,
    madeBy: "person",
    input: {
      shape: "rectangle",
      plane: "xy",
      x: `${x} mm`,
      y: `${y} mm`,
      width: `${width} mm`,
      height: `${height} mm`,
    },
  };
}

export const body = "s_plate/1";
export const plate: Step = {
  id: "s_plate",
  type: "extrude",
  version: 1,
  name: "Plate",
  enabled: true,
  madeBy: "person",
  input: { profile: { kind: "step", step: "s_base" }, distance: "10 mm" },
};
export const designWith = (outline: Step) => ({
  ...EMPTY_DESIGN,
  steps: [profile("s_base", 0, 0, 30, 20), plate, outline],
  bodies: [{ id: body, name: "Original plate" }],
});
export const cut = (distance = "12 mm", target = body) => {
  const input: CutInput = {
    profile: { kind: "step", step: "s_outline" },
    distance,
    target: { kind: "body", body: target },
  };
  return { type: "step.add", step: "extrude", id: "s_cutout", name: "Cutout", input };
};
export const view = (open: OpenDesign, number: number, bodies = [body]) =>
  waitFor(() => expect(open.shown).toMatchObject({ isBuilding: false, view: { number, bodies }, failures: new Map() }));
export const newOpen = (
  source: ReturnType<typeof designWith> | Blob,
  engine = new OtherEngine(),
  worker = new LocalWorker({ start: async () => engine }),
) => new OpenDesign("Cut test", source, { profile: "maker" }, () => worker);
