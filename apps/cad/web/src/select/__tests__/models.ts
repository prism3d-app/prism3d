import { sightOf } from "@prism3d/shared/viewport";
import { build, engine, type TestStep } from "../../engine/__tests__/model";
import type { Point } from "../../engine/engine";
import type { Model, Parts, Picked } from "../parts";

/** The bodies of a build as the page gets them. */
export function drawn(steps: readonly TestStep[], ids: readonly string[] = ["s_plate/1", "s_plate/2"]): Model[] {
  const { bodies, topologies } = build(steps);
  return bodies.map((body, at) => {
    const { mesh, ...rest } = engine.draw(body, 0.02);
    const topology = topologies[at] ?? { faces: [], edges: [], corners: [] };
    return { id: ids[at] ?? "", mesh, parts: { topology, ...rest }, isHidden: false };
  });
}

/** 40 by 20 by 10 mm, from the origin. */
export const plate = { id: "s_plate", do: "join", x: 0, y: 0, width: 40, depth: 20, height: 10 } as const;
export const hole: TestStep = { id: "s_hole", do: "cut", x: 30, y: 10, z: -1, radius: 4, height: 20 };
/** Leaves the top in two pieces. */
export const slot: TestStep = { id: "s_slot", do: "cut", x: 10, y: -1, width: 6, depth: 22, z: 6, height: 9 };

export const partsOf = (model: Model | undefined): Parts => {
  if (!model?.parts) throw new Error("Nothing was built");
  return model.parts;
};

const lists = { face: "faces", edge: "edges", corner: "corners" } as const;

/** The part whose middle is here. */
export function partAt(models: readonly Model[], kind: keyof typeof lists, [x, y, z]: Point): Picked {
  for (const model of models) {
    const { topology } = partsOf(model);
    const index = topology[lists[kind]].findIndex(({ centre: [a, b, c] }) => Math.hypot(a - x, b - y, c - z) < 0.01);
    if (index >= 0) return { body: model.id, kind, index };
  }
  throw new Error(`No ${kind} at ${x}, ${y}, ${z}`);
}

/** 10 pixels for a millimetre, with the middle of the plate in the middle of 800 by 600. */
export const looking = (from: "top" | "corner", scale = 10) =>
  sightOf(
    {
      angles: from === "top" ? [-Math.PI / 2, Math.PI / 2] : [-Math.PI / 3, Math.PI / 5],
      target: [20, 10, 5],
      scale,
      offset: [0, 0],
    },
    [800, 600],
  );
