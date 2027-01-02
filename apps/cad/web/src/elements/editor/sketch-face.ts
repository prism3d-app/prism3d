import type { DesignState } from "../../design/history";
import type { FaceReference } from "../../design/references";
import type { FaceFrame, Plane } from "../../engine/engine";
import { closestPlane, faceFrame } from "../../engine/face-frame";
import type { DrawStore } from "../../open/drawing";
import type { OpenDesign } from "../../open/open-design";
import { dot } from "../../section/plane";
import { flatFace } from "../../select/face";
import type { Model } from "../../select/parts";
import { selectionNames } from "./selected";
import type { SketchInsertion } from "./step-history";

export interface FaceChoice {
  readonly label: string;
  readonly face: FaceReference;
  readonly plane: Plane;
  readonly frame: FaceFrame;
  readonly model: Model;
  readonly index: number;
}

export interface FaceSketchChoice {
  readonly phase: "face";
  readonly choice: FaceChoice;
  readonly open: OpenDesign;
  readonly base: DesignState;
  readonly insertion?: SketchInsertion | undefined;
}

export function sketchFrame(open: OpenDesign, sketch: string) {
  const { shown } = open;
  return shown.view?.number === shown.state.number && !shown.isBuilding ? shown.sketchFrames?.get(sketch) : undefined;
}

export function selectedFlatFace(drawing: DrawStore) {
  const { models, picked } = drawing.selection;
  const [part] = picked;
  const flat = flatFace(models, part);
  return picked.length === 1 && part && flat ? { part, flat } : undefined;
}

/** Only a nameable face in the current built result can start an attached sketch. */
export function pickedFace(open: OpenDesign, drawing = open.drawing): FaceChoice | undefined {
  if (open.shown.state.number !== open.shown.view?.number || open.shown.isBuilding) return undefined;
  const selected = selectedFlatFace(drawing);
  if (!selected) return undefined;
  const { models } = drawing.selection;
  const { part, flat } = selected;
  const model = models.find(({ id }) => id === part.body);
  if (!model) return undefined;
  const plane = closestPlane(flat.normal);
  const frame = faceFrame(plane, flat.normal, flat.point);
  const face = part.reference;
  return frame && face?.kind === "face"
    ? { label: selectionNames(open.shown, drawing).fullName(part), face, plane, frame, model, index: part.index }
    : undefined;
}

export interface FaceOutline {
  readonly path: string;
  readonly area: readonly [number, number, number, number];
  /** Where the face is in space. */
  readonly frame: FaceFrame;
}

/** Project the boundary of this face only; it is a guide, never part of the profile. */
export function faceOutline({ model, index, frame }: FaceChoice): FaceOutline | undefined {
  const parts = model.parts;
  if (!parts) return undefined;
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  const path: string[] = [];
  const project = (at: number) => {
    const { points } = parts.lines;
    const offset = [
      (points[at] ?? 0) - frame.origin[0],
      (points[at + 1] ?? 0) - frame.origin[1],
      (points[at + 2] ?? 0) - frame.origin[2],
    ] as const;
    const x = dot(offset, frame.right);
    const y = -dot(offset, frame.up);
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
    return `${x} ${y}`;
  };
  for (const [at, edge] of parts.topology.edges.entries()) {
    const range = parts.lines.edges[at];
    if (!range || !edge.faces.includes(index)) continue;
    if (path.length + range.count > 8_192) return undefined;
    for (let line = range.first; line < range.first + range.count; line++)
      path.push(`M ${project(line * 6)} L ${project(line * 6 + 3)}`);
  }
  if (!path.length) return undefined;
  const size = Math.max(right - left, bottom - top, 1) * 1.35;
  return { frame, path: path.join(" "), area: [(left + right - size) / 2, (top + bottom - size) / 2, size, size] };
}
