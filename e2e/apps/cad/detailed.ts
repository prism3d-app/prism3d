import type { Design, Step } from "../../../apps/cad/web/src/design/design";

const step = (id: string, type: string, input: Step["input"]): Step => ({
  id,
  type,
  version: 1,
  name: id,
  enabled: true,
  madeBy: "person",
  input,
});

const edge = (one: string, other: string) => ({ kind: "edge", faces: [one, other] });

const holes = Array.from({ length: 48 }, (_, at) =>
  step(`s_hole_${at + 1}`, "hole", {
    x: `${15 + (at % 8) * 13} mm`,
    y: `${10 + Math.floor(at / 8) * 12} mm`,
    radius: "3 mm",
  }),
);

const corners = [1, 2, 3, 4].map((side) => edge(`s_plate/side/side_${side}`, `s_plate/side/side_${(side % 4) + 1}`));
const rims = holes.map(({ id }) => edge("s_plate/end", `${id}/side/circle_1`));

const length = (name: string, value: string) => ({ id: `p_${name}`, name, kind: "length" as const, value, note: "" });

/**
 * The part that CAD's budget is set for: a plate with rounded corners and 48 holes, each with a rounded rim. It has 51
 * steps. `thick` changes the first of them and `rounding` only the last.
 */
export const detailed: Design = {
  units: "mm",
  parameters: [length("thick", "6 mm"), length("rounding", "0.5 mm")],
  steps: [
    step("s_plate", "plate", { wide: "120 mm", deep: "80 mm", thick: "thick" }),
    step("s_corners", "rounding", { edges: corners, radius: "5 mm" }),
    ...holes,
    step("s_rims", "rounding", { edges: rims, radius: "rounding" }),
  ],
  bodies: [],
};
