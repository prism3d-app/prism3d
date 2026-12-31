import { expect, test } from "bun:test";
import type { Bounds, Transform, Vector } from "@prism3d/shared/viewport";
import { HOME, sightOf, standardView } from "../../../../../../../shared/web/src/viewport/camera";
import { IDENTITY } from "../../../../../../../shared/web/src/viewport/geometry";
import { PlacementGizmo } from "../placement-gizmo";
import type { PlacementAxis, PlacementMode } from "../placement-state";

function stage(mode: PlacementMode = "move") {
  const view = Object.assign(document.createElement("div"), {
    sight: sightOf(standardView(HOME, "top"), [120, 100]),
  });
  const canvas = document.createElement("canvas");
  view.append(canvas);
  const edits: Vector[] = [];
  const draws: Array<Transform | undefined> = [];
  const gizmo = new PlacementGizmo(view, () => draws.push(gizmo.draft));
  const state = {
    mode,
    values: (mode === "scale" ? [100, 100, 100] : [0, 0, 0]) as Vector,
    gesture: (_axis: PlacementAxis, value: number): Vector => [value, 0, 0],
    preview: (values: Vector): Transform =>
      mode === "scale"
        ? [[values[0] / 100, 0, 0], IDENTITY[1], IDENTITY[2], IDENTITY[3]]
        : [IDENTITY[0], IDENTITY[1], IDENTITY[2], values],
  };
  const bounds: Bounds = [
    [0, 0, 0],
    [20, 12, 4],
  ];
  const controls = { state, bounds, commitGesture: (values: Vector) => edits.push(values) };
  gizmo.sync(controls);
  const handle = gizmo.element.querySelector('[data-placement-axis="x"] .slicer-page-placement-handle');
  if (!handle) throw new Error("Missing x handle");
  const captures: number[] = [];
  Object.defineProperty(handle, "setPointerCapture", { value: (id: number) => captures.push(id), configurable: true });
  const pointer = (type: string, x: number, pointerId = 7, isPrimary = true, button = 0) => {
    const event = new Event(type, { cancelable: true });
    Object.assign(event, { clientX: x, clientY: 45, pointerId, isPrimary, button });
    handle.dispatchEvent(event);
  };
  return { gizmo, pointer, captures, edits, draws, view, controls };
}

test("a pointer gesture draws snapshotted drafts and commits only its own release", () => {
  const { gizmo, pointer, captures, edits, draws } = stage();
  pointer("pointerdown", 50, 5, false);
  pointer("pointerdown", 50, 6, true, 2);
  pointer("pointerdown", 50);
  pointer("pointerdown", 50, 8);
  expect(captures).toEqual([7]);
  pointer("pointermove", 70, 8);
  expect(draws).toEqual([]);
  pointer("pointermove", 70);
  expect(gizmo.draft?.[3][0]).toBeCloseTo(20);
  expect(edits).toEqual([]);
  pointer("pointerup", 72, 8);
  expect(edits).toEqual([]);
  pointer("pointerup", 72);
  expect(draws.at(-1)).toBeUndefined();
  expect(edits).toHaveLength(1);
  expect(edits[0]?.[0]).toBeCloseTo(22);
  gizmo.dispose();
  expect(gizmo.element.querySelector("svg")).toBeNull();
});

test("lost capture or a new placement gesture removes the draft without a write", () => {
  const { gizmo, pointer, edits, controls, view } = stage("scale");
  expect(gizmo.element.querySelector("rect")).not.toBeNull();
  expect(gizmo.cancel()).toBe(false);
  pointer("pointerdown", 50);
  pointer("pointermove", 60);
  expect(gizmo.draft?.[0][0]).toBeCloseTo(1 + 10 / 27);
  pointer("lostpointercapture", 60);
  expect(gizmo.draft).toBeUndefined();
  pointer("pointerdown", 50);
  pointer("pointermove", 60);
  expect(gizmo.draft?.[0][0]).toBeCloseTo(1 + 10 / 27);
  gizmo.sync({ ...controls, state: { ...controls.state } });
  expect(gizmo.draft).toBeUndefined();
  pointer("pointerup", 70);
  expect(edits).toEqual([]);
  view.classList.add("slicer-page-measuring");
  view.dispatchEvent(new CustomEvent("viewport-camera"));
  expect(gizmo.element.querySelector("svg")).toBeNull();
  gizmo.dispose();
});
