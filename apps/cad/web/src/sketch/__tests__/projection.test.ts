import { expect, test } from "bun:test";
import { readStepInput } from "../../design/step-types";
import { STEP_TYPES } from "../../step-types";
import { MAX_PROJECTIONS } from "../projection";
import { sketchInputOf, writeSketchInput } from "../sketch";

const rectangle = { shape: "rectangle", plane: "xy", x: "0 mm", y: "0 mm", width: "10 mm", height: "4 mm" } as const;
const front = { kind: "edge", faces: ["s_plate/end", "s_plate/side/front"] } as const;
const back = { kind: "edge", faces: ["s_plate/end", "s_plate/side/back"], near: ["s_slot/side/left"] } as const;
const links = [
  { id: "projection_1", edge: front },
  { id: "projection_2", edge: back },
] as const;
const linked = { ...rectangle, projections: links };

test("only version 12 and later keep projections, each with its own ID and its own model edge", () => {
  const [v11, v12] = [11, 12].map((version) => STEP_TYPES.find({ type: "sketch", version }));
  const latest = STEP_TYPES.latest("sketch");
  if (!v11 || !v12 || !latest) throw new Error("Expected registered sketch versions");
  expect(readStepInput(v11, linked)).toEqual({ ok: false, field: "input.projections" });
  expect(readStepInput(v12, linked)).toEqual({ ok: true, value: linked });
  expect(readStepInput(v12, rectangle)).toEqual({ ok: true, value: rectangle });
  expect(readStepInput(latest, linked)).toEqual({ ok: true, value: linked });
  const refused = (projections: unknown, field: string) =>
    expect(readStepInput(v12, { ...rectangle, projections })).toEqual({ ok: false, field });
  refused([], "input.projections");
  refused([links[0], { ...links[1], id: "projection_1" }], "input.projections.1.id");
  // Two links to one edge could not say which of them to pick again.
  refused([links[0], { id: "projection_2", edge: front }], "input.projections.1.edge");
  refused([{ id: "projection_1" }], "input.projections.0.edge");
  refused([{ id: "projection_1", edge: { kind: "face", face: "s_plate/end" } }], "input.projections.0.edge");
  refused([{ id: "projection_1", edge: front, curve: "line" }], "input.projections.0.curve");
  const many = Array.from({ length: MAX_PROJECTIONS + 1 }, (_, at) => ({
    id: `projection_${at + 1}`,
    edge: { kind: "edge", faces: ["s_plate/end", `s_plate/side/wall_${at}`] },
  }));
  refused(many, "input.projections");
  expect(readStepInput(v12, { ...rectangle, projections: many.slice(1) })).toMatchObject({ ok: true });
});

test("a sketch with projections reads back as it was written, without hints it does not have", () => {
  const step = {
    id: "s_linked",
    type: "sketch",
    version: 12,
    name: "Linked",
    enabled: true,
    madeBy: "person",
  } as const;
  const face = { kind: "face", face: "s_plate/end" } as const;
  const input = sketchInputOf({ ...step, input: { ...linked, face } });
  expect(input).toEqual({ ...linked, face });
  const hinted = {
    ...linked,
    face: { ...face, near: undefined },
    projections: [{ id: "a", edge: { ...front, place: undefined } }],
  };
  // Strictly equal: a hint that is undefined is not written as a key.
  expect(writeSketchInput(hinted)).toStrictEqual({ ...rectangle, face, projections: [{ id: "a", edge: front }] });
  expect(writeSketchInput(rectangle)).toEqual(rectangle);
});
