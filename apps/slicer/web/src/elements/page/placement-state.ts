import type { Bounds, Transform, Vector } from "@prism3d/shared/viewport";
import { center, IDENTITY, subtract, unionBounds } from "../../../../../../shared/web/src/viewport/geometry";
import type { EditorPlateId } from "../../open/editor-document";
import type { ModelPlacement, PlacementScene, PlacementSession } from "../../open/model-placement";
import { partKey } from "../../open/part-placements";
import type { PreviewOccurrence } from "../../open/preview-selection";
import { composePlacement, invertPlacement } from "../../placement/affine";
import { type PlateTransformEdit, plateSpaceEdit } from "../../placement/transform-selection";
import type { DirectMove } from "./part-drag";
import { turnOnPlate } from "./placement-turn";

export type PlacementMode = "move" | "rotate" | "scale";
export type PlacementAxis = "x" | "y" | "z";
export const placementAxes = ["x", "y", "z"] as const;
const zero: Vector = [0, 0, 0];
const full: Vector = [100, 100, 100];
const nudgeKeys = { ArrowLeft: ["x", -1], ArrowRight: ["x", 1], ArrowDown: ["y", -1], ArrowUp: ["y", 1] } as const;

function nudgeDirection(event: KeyboardEvent) {
  if (event.ctrlKey || event.altKey || event.metaKey) return;
  const target = event.target;
  if (!(target instanceof Element) || !target.closest("viewport-view canvas,.slicer-page-part-select")) return;
  return Object.hasOwn(nudgeKeys, event.key) ? nudgeKeys[event.key as keyof typeof nudgeKeys] : undefined;
}

export function nudgeSelection(
  event: KeyboardEvent,
  state: PlacementState | undefined,
  commit: (values: Vector) => void,
) {
  const direction = nudgeDirection(event);
  if (!direction || !state) return false;
  event.preventDefault();
  if (!event.repeat) {
    const [axis, sign] = direction;
    const current = state.values[axis === "x" ? 0 : 1];
    commit(state.with(axis, current + sign * (event.shiftKey ? 10 : 1)));
  }
  return true;
}

export function directMove(
  state: PlacementState,
  currentScene: () => boolean,
  submit: (values: Vector) => void,
): DirectMove {
  const [x, y, z] = state.values;
  const values = ([dx, dy]: Vector): Vector => [x + dx, y + dy, z];
  return {
    current: () => currentScene() && state.current,
    preview: (delta) => state.preview(values(delta)),
    commit: (delta) => submit(values(delta)),
  };
}

function setAxis(values: Vector, axis: PlacementAxis, value: number): Vector {
  const [x, y, z] = values;
  if (axis === "x") return [value, y, z];
  if (axis === "y") return [x, value, z];
  return [x, y, value];
}

export function keepSelected(keys: Set<string>, occurrences: readonly PreviewOccurrence[]) {
  const available = new Set(occurrences.map(({ part }) => partKey(part)));
  for (const key of keys) if (!available.has(key)) keys.delete(key);
}

export function selectionBounds(occurrences: readonly PreviewOccurrence[]): Bounds | undefined {
  const [first, ...rest] = occurrences;
  return first && rest.reduce((bounds, part) => unionBounds(bounds, part.bounds), first.bounds);
}

export function decorateSelection(
  scene: PlacementScene,
  selected: readonly PreviewOccurrence[],
  transform?: Transform,
) {
  const bodies = [...scene.bodies];
  for (const { start, end } of selected) {
    for (let index = start; index < end; index++) {
      const body = bodies[index];
      if (!body) continue;
      bodies[index] = transform
        ? { ...body, highlighted: true, transform: composePlacement(transform, body.transform ?? IDENTITY) }
        : { ...body, highlighted: true };
    }
  }
  return bodies;
}

function position(bounds: Bounds): Vector {
  const [x, y] = center(bounds);
  return [x, y, bounds[0][2]];
}

function startValues(mode: PlacementMode, bounds: Bounds) {
  if (mode === "move") return position(bounds);
  return mode === "rotate" ? zero : full;
}

function editOf(mode: PlacementMode, values: Vector, start: Vector): PlateTransformEdit {
  if (mode === "move") return { type: "translate", deltaMm: subtract(values, start) };
  if (mode === "rotate") return { type: "rotate", degrees: values };
  const [x, y, z] = values;
  return { type: "scale", factors: [x / 100, y / 100, z / 100] };
}

/** A placement interaction retains one baseline for absolute inspector values, not undo state. */
export class PlacementState {
  readonly start: Vector;
  readonly dimensions: Vector;
  #values: Vector;
  uniform = true;

  private constructor(
    readonly mode: PlacementMode,
    private readonly bounds: Bounds,
    private readonly session: PlacementSession,
  ) {
    this.start = startValues(mode, bounds);
    this.#values = this.start;
    this.dimensions = subtract(bounds[1], bounds[0]);
  }

  static open(
    model: ModelPlacement,
    plate: EditorPlateId,
    scene: PlacementScene,
    selected: readonly PreviewOccurrence[],
    mode: PlacementMode,
  ) {
    const bounds = selectionBounds(selected);
    if (!bounds) return;
    const session = model.begin(plate, scene, new Set(selected.map(({ part }) => partKey(part))));
    return session ? new PlacementState(mode, bounds, session) : undefined;
  }

  get current() {
    return this.session.current();
  }

  get values() {
    return this.#values;
  }

  get dimensionsMm(): Vector {
    const [x, y, z] = this.dimensions;
    const [a, b, c] = this.#values;
    return [(x * a) / 100, (y * b) / 100, (z * c) / 100];
  }

  set(axis: PlacementAxis, value: number) {
    return this.apply(this.with(axis, value));
  }

  with(axis: PlacementAxis, value: number): Vector {
    return this.mode === "scale" && this.uniform ? [value, value, value] : setAxis(this.#values, axis, value);
  }

  gesture(axis: PlacementAxis, value: number): Vector {
    return this.mode === "rotate" ? turnOnPlate(this.#values, setAxis(zero, axis, value)) : this.with(axis, value);
  }

  preview(values: Vector, base = this.#values) {
    const current = plateSpaceEdit(editOf(this.mode, base, this.start), this.bounds);
    const next = plateSpaceEdit(editOf(this.mode, values, this.start), this.bounds);
    const inverse = current && invertPlacement(current);
    return next && inverse ? composePlacement(next, inverse) : undefined;
  }

  apply(values: Vector) {
    if (!this.session.commit(editOf(this.mode, values, this.start))) return false;
    this.#values = values;
    return true;
  }
}
