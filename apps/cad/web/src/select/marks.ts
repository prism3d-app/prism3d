import type { Marks, Stroke, Tint, Vector } from "@prism3d/shared/viewport";
import type { Model, Parts, Picked } from "./parts";
import type { Selection } from "./selection";

const EDGE: Vector = [1, 0.8, 0.56];
const POINTED: Vector = [1, 1, 1];
const SELECTED: Vector = [0.64, 0.92, 1];
/** More lines than this say nothing at any size, and slow the view down. */
const MAX_LINES = 200_000;

function linesOf({ points, edges }: Parts["lines"], wanted: readonly number[]) {
  const parts = wanted.map((edge) => {
    const { first = 0, count = 0 } = edges[edge] ?? {};
    return points.subarray(first * 6, (first + count) * 6);
  });
  const all = new Float32Array(parts.reduce((sum, { length }) => sum + length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

/** Kept with the part, so that the view does not get the same lines again when the pointer moves on. */
const outlines = new WeakMap<Picked, Float32Array>();

function outlineOf(part: Picked, parts: Parts) {
  const outline = outlines.get(part) ?? linesAround(part, parts);
  outlines.set(part, outline);
  return outline;
}

/** The lines along the part, or around it. A corner is one line without a length. */
function linesAround({ kind, index }: Picked, { topology, lines }: Parts) {
  if (kind === "body") return lines.points;
  if (kind === "corner") {
    const { centre = [0, 0, 0] } = topology.corners[index] ?? {};
    return new Float32Array([...centre, ...centre]);
  }
  if (kind === "edge") return linesOf(lines, [index]);
  return linesOf(
    lines,
    topology.edges.flatMap(({ faces }, edge) => (faces.includes(index) ? edge : [])),
  );
}

const modelOf = (models: readonly Model[], part: Picked) => models.find(({ id }) => id === part.body);

function tintsOf(models: readonly Model[], picked: readonly Picked[]): Tint[] {
  return picked.flatMap((part) => {
    const model = part.kind === "face" ? modelOf(models, part) : undefined;
    const ranges = model?.parts?.faces.filter(({ face }) => face === part.index) ?? [];
    return ranges.map(({ first, count }) => ({
      geometry: (model as Model).mesh,
      first,
      count,
      color: SELECTED,
      opacity: 0.24,
    }));
  });
}

function stroke(models: readonly Model[], part: Picked, look: { line: number; dot: number; dash?: number }) {
  const parts = modelOf(models, part)?.parts;
  if (!parts) return [];
  const { line, dot, dash } = look;
  const width = part.kind === "corner" ? dot : line;
  return [{ points: outlineOf(part, parts), width, ...(dash && part.kind !== "corner" && { dash }) }];
}

/** The lines of every body, for as long as it is in view. */
function edgesOf(models: readonly Model[]): Stroke[] {
  const drawn = models.flatMap(({ parts, isHidden }) => (parts && !isHidden ? parts.lines.points : []));
  if (drawn.reduce((sum, { length }) => sum + length / 6, 0) > MAX_LINES) return [];
  return drawn.filter(({ length }) => length > 0).map((points) => ({ points, color: EDGE, width: 1.25 }));
}

/** What is drawn over the model: its edges, what is selected, and what a click would select. */
export function marksOf(
  { models, picked, pointed }: Pick<Selection, "models" | "picked" | "pointed">,
  preview: readonly Picked[] = [],
): Marks {
  const selected = picked.flatMap((part) => stroke(models, part, { line: 3, dot: 11 }));
  const light = (pointed ? [pointed] : preview).flatMap((part) =>
    stroke(models, part, { line: 1.75, dot: 7, dash: 6 }),
  );
  return {
    tints: tintsOf(models, picked),
    strokes: [
      ...edgesOf(models),
      ...selected.map((one) => ({ ...one, color: SELECTED })),
      ...light.map((one) => ({ ...one, color: POINTED })),
    ],
  };
}
