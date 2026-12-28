import { type Marks, NO_MARKS, type Stroke } from "@prism3d/shared/viewport";
import type { MeasureValue } from "../../../../../../shared/web/src/viewport/measure-panel";
import { type MeasurePick, readFeatures } from "../../measure/feature-reading";

export type PickKind = MeasurePick["kind"];
export type Picks = readonly [] | readonly [MeasurePick] | readonly [MeasurePick, MeasurePick];

export const pickNames = { point: "Point", edge: "Mesh edge", face: "Planar face" } as const;

const units = { length: " mm", area: " mm²", angle: "°", distance: " mm" } as const;

export function measureValues(picks: Picks): readonly MeasureValue[] {
  const points = picks.every(({ kind }) => kind === "point");
  const labels = {
    length: "Length",
    area: "Area",
    distance: points ? "Point distance" : "Shortest distance",
    angle: picks[0]?.kind === "edge" ? "Edge angle" : "Plane angle",
  };
  return readFeatures(picks).map(({ kind, value }) => ({
    label: labels[kind],
    text: `${value.toFixed(2)}${units[kind]}`,
  }));
}

const blue = [0.1, 0.63, 0.92] as const;

function mark(pick: MeasurePick): Stroke {
  if (pick.kind === "point")
    return { points: new Float32Array([...pick.position, ...pick.position]), color: blue, width: 9 };
  const lines = pick.kind === "edge" ? [pick.ends] : pick.outline;
  return { points: new Float32Array(lines.flatMap(([a, b]) => [...a, ...b])), color: blue, width: 3 };
}

export function measureMarks(picks: Picks | undefined): Marks {
  return picks?.length ? { tints: [], strokes: picks.map(mark) } : NO_MARKS;
}

export function pickNote(picks: Picks, kind: PickKind, miss: boolean, values: readonly MeasureValue[]) {
  const prefixes = {
    point: "No model surface at that location. ",
    edge: "No visible mesh edge near that location. ",
    face: "No visible planar face at that location. ",
  };
  const prefix = miss ? prefixes[kind] : "";
  const target = {
    point: "location on a visible model surface",
    edge: "visible mesh edge",
    face: "visible planar face",
  }[kind];
  if (!values.length && picks.length < 2) {
    const which = kind !== "point" ? "a" : picks.length ? "a second" : "the first";
    return `${prefix}Click ${which} ${target}.`;
  }
  const distance =
    picks.length === 2 && !values.some(({ label }) => label.endsWith("distance"))
      ? " Shortest distance is unavailable for these picks."
      : "";
  const angle =
    picks.length === 2 && picks.every(({ kind: picked }) => picked === "point") && values.length === 1
      ? " Plane angle is unavailable for these points."
      : "";
  const next = picks.length === 2 ? "Click to start a new pair." : `Click a ${target} to add a second pick.`;
  return `${prefix}Approximate — measured from mesh triangles.${distance}${angle} ${next}`;
}
