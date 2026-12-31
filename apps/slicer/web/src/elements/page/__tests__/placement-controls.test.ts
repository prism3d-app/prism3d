import { expect, test } from "bun:test";
import { bodyId, type Transform } from "@prism3d/shared/viewport";
import { fireEvent, screen } from "@testing-library/dom";
import {
  bracket,
  bracketBase,
  bracketTab,
  enter,
  field,
  mountPlacement,
  row,
  siblingScene,
  sourceScene,
  spacer,
  spacerBody,
  tool,
  translation,
  typeValue,
} from "./placement-controls-fixture";

const xPosition = "X position (millimetres)";
const yPosition = "Y position (millimetres)";
const zPosition = "Z position (millimetres)";
const zRotation = "Z rotation (degrees)";
const xScale = "X scale (percent)";
const yScale = "Y scale (percent)";
const zScale = "Z scale (percent)";

test("row and viewport picks share occurrence selection, even for a multi-body part", () => {
  const { controls } = mountPlacement();
  expect(tool("Move")).toHaveProperty("disabled", false);
  expect(row("Hidden clip")).toHaveProperty("disabled", true);
  expect(screen.queryByRole("button", { name: "Select Reference" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Select Insert" })).toBeNull();
  expect(controls.decorate(sourceScene)).toEqual(sourceScene.bodies);

  row("Bracket").click();
  expect(row("Bracket").getAttribute("aria-pressed")).toBe("true");
  expect(
    controls
      .decorate(sourceScene)
      .filter((body) => body.highlighted)
      .map(({ id }) => id),
  ).toEqual([bracketBase, bracketTab]);

  controls.pick(spacerBody, true);
  expect(row("Spacer").getAttribute("aria-pressed")).toBe("true");
  expect(controls.bounds).toEqual([
    [4, 2, 1],
    [36, 12, 7],
  ]);
  fireEvent.click(row("Bracket"), { shiftKey: true });
  expect(controls.bounds).toEqual([
    [24, 6, 2],
    [36, 12, 6],
  ]);

  controls.pick(bracketTab, false);
  expect(row("Spacer").getAttribute("aria-pressed")).toBe("false");
  expect(row("Bracket").getAttribute("aria-pressed")).toBe("true");
  controls.pick(bracketBase, true);
  expect(row("Bracket").getAttribute("aria-pressed")).toBe("false");
  expect(tool("Move")).toHaveProperty("disabled", false);

  row("Spacer").click();
  controls.pick(bodyId("plate-grid"), false);
  expect(controls.bounds).toBeUndefined();
  expect(row("Spacer").getAttribute("aria-pressed")).toBe("false");
});

test("Escape first discards the typed draft, then closes the current tool and returns focus to its opener", () => {
  const { editor } = mountPlacement();
  row("Bracket").click();
  const move = tool("Move");
  move.click();
  expect(move.getAttribute("aria-pressed")).toBe("true");
  const x = field(xPosition);
  typeValue(x, "17");

  expect(fireEvent.keyDown(x, { key: "Escape" })).toBe(false);
  expect(x.valueAsNumber).toBe(8);
  expect(document.activeElement).toBe(x);
  expect(tool("Move").getAttribute("aria-pressed")).toBe("true");

  expect(fireEvent.keyDown(row("Bracket"), { key: "Escape" })).toBe(false);
  expect(screen.queryByRole("region")).toBeNull();
  expect(tool("Select").getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(move);
  expect(row("Bracket").getAttribute("aria-pressed")).toBe("true");
  expect(editor.history.undo).toBe(false);
});

test("a row or viewport arrow nudges the selected part by 1 mm, or 10 mm with Shift", () => {
  const { editor, placements } = mountPlacement();
  row("Bracket").click();
  tool("Move").click();
  expect(fireEvent.keyDown(row("Bracket"), { key: "ArrowLeft" })).toBe(false);
  expect(placements()).toEqual([{ part: bracket, transform: translation(-1, 0, 0) }]);
  expect(fireEvent.keyDown(screen.getByLabelText("3D plate"), { key: "ArrowUp", shiftKey: true })).toBe(false);
  expect(placements()).toEqual([{ part: bracket, transform: translation(-1, 10, 0) }]);

  expect(editor.command({ type: "undo" })).toBe(true);
  expect(placements()).toEqual([{ part: bracket, transform: translation(-1, 0, 0) }]);
  expect(editor.command({ type: "undo" })).toBe(true);
  expect(placements()).toEqual([]);
  expect(editor.history.undo).toBe(false);
});

test("arrow shortcuts leave unrelated keys and fields alone, and do not commit key repeats", () => {
  const { editor, placements } = mountPlacement();
  expect(fireEvent.keyDown(row("Bracket"), { key: "ArrowDown" })).toBe(true);
  row("Bracket").click();
  tool("Rotate").click();
  expect(fireEvent.keyDown(row("Bracket"), { key: "ArrowDown" })).toBe(true);

  tool("Move").click();
  expect(fireEvent.keyDown(row("Bracket"), { key: "ArrowRight", ctrlKey: true })).toBe(true);
  expect(fireEvent.keyDown(row("Bracket"), { key: "Enter" })).toBe(true);
  expect(fireEvent.keyDown(field(yPosition), { key: "ArrowUp" })).toBe(true);
  expect(fireEvent.keyDown(row("Bracket"), { key: "ArrowRight", repeat: true })).toBe(false);
  expect(placements()).toEqual([]);
  expect(editor.history.undo).toBe(false);
});

test("typed positions move an entire group in one undo step without invalidating the sibling plate", () => {
  const { editor, placements } = mountPlacement();
  const editedPlate = editor.untilEdited("plate1");
  const sibling = editor.untilEdited("plate2");
  row("Bracket").click();
  fireEvent.click(row("Spacer"), { shiftKey: true });
  tool("Move").click();
  expect([field(xPosition).valueAsNumber, field(yPosition).valueAsNumber, field(zPosition).valueAsNumber]).toEqual([
    20, 7, 1,
  ]);

  enter(zPosition, "-2");
  expect(field(zPosition).valueAsNumber).toBe(-2);
  expect(placements()).toEqual([
    { part: bracket, transform: translation(0, 0, -3) },
    { part: spacer, transform: translation(0, 0, -3) },
  ]);
  expect(editedPlate?.aborted).toBe(true);
  expect(sibling?.aborted).toBe(false);
  expect(placements("plate2")).toEqual([]);
  expect(editor.command({ type: "undo" })).toBe(true);
  expect(placements()).toEqual([]);
  expect(editor.history.undo).toBe(false);
});

test("typed group rotation is relative to one baseline and Reset restores it through history", () => {
  const { editor, placements } = mountPlacement();
  row("Bracket").click();
  fireEvent.click(row("Spacer"), { shiftKey: true });
  tool("Rotate").click();
  expect(field(zRotation).valueAsNumber).toBe(0);

  enter(zRotation, "90");
  const positive: Transform = [
    [0, 1, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [27, -13, 0],
  ];
  expect(placements()).toEqual([
    { part: bracket, transform: positive },
    { part: spacer, transform: positive },
  ]);
  enter(zRotation, "-90");
  const negative: Transform = [
    [0, -1, 0],
    [1, 0, 0],
    [0, 0, 1],
    [13, 27, 0],
  ];
  expect(placements()).toEqual([
    { part: bracket, transform: negative },
    { part: spacer, transform: negative },
  ]);

  screen.getByRole("button", { name: "Reset" }).click();
  expect(field(zRotation).valueAsNumber).toBe(0);
  expect(placements()).toEqual([]);
  expect(editor.command({ type: "undo" })).toBe(true);
  expect(placements()).toEqual([
    { part: bracket, transform: negative },
    { part: spacer, transform: negative },
  ]);
});

test("Reset restores the placement from before the tool opened, not the imported placement", () => {
  const { placements, show } = mountPlacement();
  row("Bracket").click();
  tool("Move").click();
  enter(xPosition, "18");
  show("plate1", {
    ...sourceScene,
    bodies: sourceScene.bodies.map((body) => {
      if (body.id === bracketBase) return { ...body, transform: translation(10, 0, 0) };
      if (body.id === bracketTab) return { ...body, transform: translation(18, 3, 3) };
      return body;
    }),
    occurrences: sourceScene.occurrences.map((entry) =>
      entry.part === bracket
        ? {
            ...entry,
            bounds: [
              [14, 2, 1],
              [22, 8, 7],
            ],
          }
        : entry,
    ),
  });
  tool("Rotate").click();
  enter(zRotation, "90");
  expect(placements()).toEqual([
    {
      part: bracket,
      transform: [
        [0, 1, 0],
        [-1, 0, 0],
        [0, 0, 1],
        [23, -3, 0],
      ],
    },
  ]);

  screen.getByRole("button", { name: "Reset" }).click();
  expect(field(zRotation).valueAsNumber).toBe(0);
  expect(placements()).toEqual([{ part: bracket, transform: translation(10, 0, 0) }]);
});

test("uniform scale changes every axis, while unlocking scale keeps the other percentages", () => {
  const { controls, placements } = mountPlacement();
  row("Bracket").click();
  tool("Scale").click();
  enter(yScale, "200");
  expect([field(xScale).valueAsNumber, field(yScale).valueAsNumber, field(zScale).valueAsNumber]).toEqual([
    200, 200, 200,
  ]);
  expect(controls.state?.dimensionsMm).toEqual([16, 12, 12]);
  expect(placements()).toEqual([
    {
      part: bracket,
      transform: [
        [2, 0, 0],
        [0, 2, 0],
        [0, 0, 2],
        [-8, -5, -4],
      ],
    },
  ]);

  screen.getByRole("checkbox", { name: "Uniform scale", checked: true }).click();
  enter(xScale, "150");
  expect([field(xScale).valueAsNumber, field(yScale).valueAsNumber, field(zScale).valueAsNumber]).toEqual([
    150, 200, 200,
  ]);
  expect(controls.state?.dimensionsMm).toEqual([12, 12, 12]);
  expect(placements()).toEqual([
    {
      part: bracket,
      transform: [
        [1.5, 0, 0],
        [0, 2, 0],
        [0, 0, 2],
        [-4, -5, -4],
      ],
    },
  ]);
});

test("invalid scale input leaves the inspector, placement and undo history unchanged", () => {
  const { editor, placements } = mountPlacement();
  row("Bracket").click();
  tool("Scale").click();
  // Zero fails input validation; the positive tiny scale passes the field but is refused by the model.
  enter(xScale, "0");
  expect(field(xScale).valueAsNumber).toBe(100);
  enter(xScale, "0.000001");
  expect(field(xScale).valueAsNumber).toBe(100);
  expect(placements()).toEqual([]);
  expect(editor.history.undo).toBe(false);

  enter(xScale, "50");
  expect(field(yScale).valueAsNumber).toBe(50);
  expect(placements()).toEqual([
    {
      part: bracket,
      transform: [
        [0.5, 0, 0],
        [0, 0.5, 0],
        [0, 0, 0.5],
        [4, 2.5, 2],
      ],
    },
  ]);
});

test("Undo rejects a retained placement session and the inspector recovers when fresh geometry arrives", () => {
  const { controls, editor, placements, show } = mountPlacement();
  row("Bracket").click();
  tool("Move").click();
  const session = controls.state;
  if (!session) throw new Error("Missing move state");
  enter(xPosition, "13");
  expect(placements()).toEqual([{ part: bracket, transform: translation(5, 0, 0) }]);

  expect(editor.command({ type: "undo" })).toBe(true);
  expect(session.set("x", 19)).toBe(false);
  expect(fireEvent.keyDown(row("Bracket"), { key: "ArrowRight" })).toBe(true);
  controls.commit("x", 17);
  expect(screen.queryByRole("region")).toBeNull();
  expect(placements()).toEqual([]);
  expect(editor.history).toEqual({ undo: false, redo: true });

  show("plate1", { ...sourceScene });
  expect(field(xPosition).valueAsNumber).toBe(8);
  enter(xPosition, "11");
  expect(placements()).toEqual([{ part: bracket, transform: translation(3, 0, 0) }]);
});

test("switching plates clears the tool and selection rather than carrying a draft to the new plate", () => {
  const { editor, placements, show } = mountPlacement();
  row("Bracket").click();
  tool("Move").click();
  typeValue(field(xPosition), "17");

  show("plate2");
  expect(screen.queryByRole("group", { name: "Part placement" })).toBeNull();
  expect(row("Insert")).toHaveProperty("disabled", true);
  show("plate2", siblingScene);
  expect(screen.queryByRole("region")).toBeNull();
  expect(tool("Select").getAttribute("aria-pressed")).toBe("true");
  expect(tool("Move")).toHaveProperty("disabled", false);

  tool("Move").click();
  expect(row("Insert").getAttribute("aria-pressed")).toBe("true");
  expect(field(xPosition).valueAsNumber).toBe(2);
  expect(placements()).toEqual([]);
  expect(placements("plate2")).toEqual([]);
  expect(editor.history.undo).toBe(false);
});

test("an occurrence removed from the preview no longer stays selected or editable", () => {
  const { controls, editor, show } = mountPlacement();
  row("Bracket").click();
  tool("Move").click();
  expect(editor.editParts({ type: "remove-part", from: "plate1", part: bracket })).toBe(true);
  const body = sourceScene.bodies.find(({ id }) => id === spacerBody);
  if (!body) throw new Error("Missing spacer body");
  show("plate1", {
    ...sourceScene,
    bodies: [body],
    occurrences: [
      {
        part: spacer,
        name: "Spacer",
        bounds: [
          [24, 6, 2],
          [36, 12, 6],
        ],
        start: 0,
        end: 1,
      },
    ],
  });
  expect(controls.bounds).toBeUndefined();
  expect(screen.queryByRole("region")).toBeNull();
  expect(tool("Move")).toHaveProperty("disabled", false);
});

test("choose a transform before selecting among multiple parts", () => {
  const { controls, editor } = mountPlacement();
  expect(controls.canDuplicate).toBe(false);
  tool("Rotate").click();
  expect(screen.getByText("Select a part to rotate.").isConnected).toBe(true);
  expect(fireEvent.keyDown(tool("Rotate"), { key: "Escape" })).toBe(false);
  tool("Scale").click();
  row("Spacer").click();
  expect(field(xScale).valueAsNumber).toBe(100);
  expect(controls.canDuplicate).toBe(true);
  expect(editor.history.undo).toBe(false);
});

test("dragging a picked member preserves the group and applies one plate-local translation", () => {
  const { controls, editor, placements } = mountPlacement();
  controls.pick(bracketBase, false);
  controls.pick(spacerBody, true);
  const drag = controls.beginDrag(bracketTab);
  expect(drag?.preview([6, -2, 0])).toEqual(translation(6, -2, 0));
  expect(editor.history.undo).toBe(false);
  expect(controls.summary?.selectionCount).toBe(2);
  drag?.commit([6, -2, 0]);
  expect(placements()).toEqual([
    { part: bracket, transform: translation(6, -2, 0) },
    { part: spacer, transform: translation(6, -2, 0) },
  ]);
  expect(editor.command({ type: "undo" })).toBe(true);
  expect(placements()).toEqual([]);
  expect(drag?.current()).toBe(false);
});

test("a draft rotates all bodies of the selected occurrence without mutating the scene or document", () => {
  const { controls, editor, placements } = mountPlacement();
  controls.pick(bracketTab, false);
  tool("Rotate").click();
  const state = controls.state;
  if (!state) throw new Error("Missing rotate state");
  const draft = state.preview(state.with("z", 90));
  expect(
    controls.decorate(sourceScene, draft).map(({ id, highlighted, transform }) => ({ id, highlighted, transform })),
  ).toEqual([
    {
      id: bracketBase,
      highlighted: true,
      transform: [
        [0, 1, 0],
        [-1, 0, 0],
        [0, 0, 1],
        [13, -3, 0],
      ],
    },
    {
      id: bracketTab,
      highlighted: true,
      transform: [
        [0, 1, 0],
        [-1, 0, 0],
        [0, 0, 1],
        [10, 5, 3],
      ],
    },
    { id: spacerBody, highlighted: undefined, transform: undefined },
  ]);
  expect(sourceScene.bodies.map(({ transform }) => transform)).toEqual([undefined, translation(8, 3, 3), undefined]);
  expect(placements()).toEqual([]);
  expect(editor.history.undo).toBe(false);
  expect(state.preview(state.with("z", 361))).toBeUndefined();
});

test("after a typed placement, the next drag preview represents only the uncommitted delta", () => {
  const { controls, placements, show } = mountPlacement();
  row("Bracket").click();
  tool("Move").click();
  enter(xPosition, "13");
  const state = controls.state;
  if (!state) throw new Error("Missing move state");
  expect(controls.decorate(sourceScene)[0]?.transform).toEqual(translation(5, 0, 0));
  const draft = state.preview(state.with("x", 11));
  expect(draft).toEqual(translation(-2, 0, 0));
  expect(controls.decorate(sourceScene, draft)[0]?.transform).toEqual(translation(3, 0, 0));
  expect(placements()).toEqual([{ part: bracket, transform: translation(5, 0, 0) }]);
  const fresh = { ...sourceScene, bodies: controls.decorate(sourceScene) };
  show("plate1", fresh);
  expect(controls.pending).toBeUndefined();
  expect(controls.decorate(fresh)[0]?.transform).toEqual(translation(5, 0, 0));
});

test("an edit whose composed draw transform would exceed the renderer envelope makes no history entry", () => {
  const { controls, editor, show, placements } = mountPlacement();
  const first = sourceScene.bodies[0];
  const occurrence = sourceScene.occurrences[0];
  if (!first || !occurrence) throw new Error("Missing assembly");
  show("plate1", {
    ...sourceScene,
    bodies: [
      {
        ...first,
        transform: [
          [1e7, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
          [0, 0, 0],
        ],
      },
    ],
    occurrences: [
      {
        ...occurrence,
        start: 0,
        end: 1,
        bounds: [
          [0, 0, 0],
          [1, 1, 1],
        ],
      },
    ],
  });
  row("Bracket").click();
  tool("Scale").click();
  controls.setUniform(false);
  controls.commit("x", 1e8);
  expect(placements()).toEqual([]);
  expect(editor.history.undo).toBe(false);
  controls.commit("x", 200);
  expect(placements()[0]?.transform[0]).toEqual([2, 0, 0]);
  expect(editor.history.undo).toBe(true);
});
