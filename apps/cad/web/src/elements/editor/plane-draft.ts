import type { Design } from "../../design/design";
import type { Plane } from "../../engine/engine";
import { isPlaced, type Placement, readPlacement } from "../../sketch/placement";
import type { SketchInput } from "../../sketch/sketch";
import { emptySketch, withUnit } from "./sketch-input";
import type { Drawing } from "./sketch-mode";
import type { SketchInsertion } from "./step-history";

export type PlaneField = "distance" | "angle";

/** The plane being chosen for a new sketch, or changed for the sketch that is open. */
export interface PlaneDraft extends Placement<string> {
  readonly phase: "plane";
  readonly plane: Plane;
  readonly faceUnavailable?: boolean;
  readonly issue?: string | undefined;
  readonly insertion?: SketchInsertion | undefined;
  /** The open sketch to go back to. Its base plane stays as it is. */
  readonly drawing?: Drawing;
}

export const newPlane = (faceUnavailable: boolean): PlaneDraft => ({
  phase: "plane",
  plane: "xy",
  distance: "0",
  angle: "0",
  axis: "across",
  faceUnavailable,
});

/** Only a sketch on a base plane can be moved; a face already fixes where its sketch is. */
export function replacePlane(drawing: Drawing): PlaneDraft | undefined {
  const { plane, face, placement } = drawing.input;
  if (face || drawing.pending || drawing.input.links?.length) return undefined;
  return { ...newPlane(false), plane, ...placement, drawing };
}

type Chosen = { readonly placement: Placement<string> | undefined } | { readonly issue: string };

/** The placement to save, with units. A plane left where its base plane is saves nothing. */
export function chosenPlacement({ distance, angle, axis }: PlaneDraft, design: Design): Chosen {
  const placement = { distance: withUnit(distance, design.units), angle: withUnit(angle, "deg"), axis };
  const read = readPlacement(placement, design);
  if (!read) return { issue: "Enter a valid offset distance and tilt angle." };
  return { placement: isPlaced(read) ? placement : undefined };
}

export function withPlacement<T extends SketchInput>(input: T, placement: Placement<string> | undefined): T {
  const { placement: _, ...rest } = input;
  return (placement ? { ...rest, placement } : rest) as T;
}

/** The open sketch on its new plane. What was drawn keeps its sketch coordinates. */
const placedDrawing = (drawing: Drawing, placement: Placement<string> | undefined) =>
  ({ ...drawing, input: withPlacement(drawing.input, placement), issue: undefined }) as Drawing;

export const firstSketch = (plane: Plane, placement: Placement<string> | undefined) =>
  emptySketch("rectangle", plane, undefined, placement ? { placement } : undefined);

interface Sketching {
  design(): Design | undefined;
  begin(input: SketchInput, insertion?: SketchInsertion): void;
  show(mode: PlaneDraft | Drawing, focus?: string): void;
  cancel(): void;
}

export const planeFocus = "#cad-plane-distance";
const planeToolFocus = ".cad-sketch-plane";

/** Choosing a plane changes only the unfinished sketch. Finish sketch saves it with everything else. */
export function planeActions(current: () => PlaneDraft | undefined, sketch: Sketching) {
  const change = (next: Partial<PlaneDraft>) => {
    const mode = current();
    if (mode) sketch.show({ ...mode, ...next, issue: undefined });
  };
  const cancel = () => {
    const drawing = current()?.drawing;
    if (drawing) sketch.show(drawing, planeToolFocus);
    else sketch.cancel();
  };
  return {
    plane: (plane: Plane) => change({ plane }),
    axis: (axis: PlaneDraft["axis"]) => change({ axis }),
    input: (field: PlaneField, value: string) => change({ [field]: value }),
    cancel,
    submit(event: SubmitEvent) {
      event.preventDefault();
      const mode = current();
      const design = sketch.design();
      if (!mode || !design) return;
      const chosen = chosenPlacement(mode, design);
      if ("issue" in chosen) return sketch.show({ ...mode, issue: chosen.issue }, planeFocus);
      const { drawing, plane, insertion } = mode;
      if (!drawing) return sketch.begin(firstSketch(plane, chosen.placement), insertion);
      sketch.show(placedDrawing(drawing, chosen.placement), planeToolFocus);
    },
  };
}

export type PlaneActions = ReturnType<typeof planeActions>;
