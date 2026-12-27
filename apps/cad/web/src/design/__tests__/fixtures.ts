import type { Command } from "../apply";
import { type Design, EMPTY_DESIGN, type NewId } from "../design";
import { DesignHistory } from "../history";
import { StepTypes } from "../step-types";

/** Stand-ins with every kind of field. The features that add real steps own theirs. */
export const types = new StepTypes([
  { type: "outline", version: 1, fields: { size: { kind: "formula", of: "length" } } },
  {
    type: "raise",
    version: 1,
    fields: {
      from: { kind: "reference", to: ["step", "item"] },
      height: { kind: "formula", of: "length" },
    },
  },
  {
    type: "raise",
    version: 2,
    fields: {
      from: { kind: "reference", to: ["step", "item", "body", "origin", "face", "edge", "corner"] },
      height: { kind: "formula", of: "length" },
      result: { kind: "choice", from: ["new", "join", "cut"] },
      through: { kind: "flag", optional: true },
      copies: {
        kind: "list",
        optional: true,
        min: 1,
        max: 3,
        of: {
          kind: "group",
          fields: { count: { kind: "formula", of: "number" }, turn: { kind: "formula", of: "angle" } },
        },
      },
    },
  },
]);

export function counter(): NewId {
  let next = 0;
  return (prefix) => `${prefix}_${String(++next).padStart(4, "0")}`;
}

export const open = (design: Design = EMPTY_DESIGN) => new DesignHistory(design, { types, newId: counter() });

export const send = (history: DesignHistory, command: Command, by: "person" | "agent" = "person") =>
  history.run(command, history.state.number, by);

export const outline = "s_outline";
export const block = "s_block";
export const wall = "p_wall";

/** `wall` is 2 mm. An outline of ten walls is raised to `wall * 5`. */
export const plate: Design = {
  units: "mm",
  parameters: [{ id: wall, name: "wall", kind: "length", value: "2 mm", note: "" }],
  steps: [
    {
      id: outline,
      type: "outline",
      version: 1,
      name: "Outline",
      enabled: true,
      madeBy: "person",
      input: { size: "wall * 10" },
    },
    {
      id: block,
      type: "raise",
      version: 2,
      name: "Block",
      enabled: true,
      madeBy: "agent",
      input: { from: { kind: "step", step: outline }, height: "wall * 5", result: "new" },
    },
  ],
  bodies: [{ id: `${block}/1`, name: "Plate" }],
};
