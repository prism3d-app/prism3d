import { type Marks, NO_MARKS, type Stroke } from "@prism3d/shared/viewport";
import type { MeasureValue } from "../../../../../../shared/web/src/viewport/measure-panel";
import { type MeasurePick, readFeatures } from "../../measure/feature-reading";
import type { RimFeature } from "../../measure/surface";

export type Pick = MeasurePick | RimFeature;
export type PickKind = Pick["kind"];
export type Picks = readonly [] | readonly [Pick] | readonly [MeasurePick, MeasurePick];

export const pickNames = { point: "Point", edge: "Mesh edge", face: "Planar face", rim: "Circular rim" } as const;
export const isPickKind = (value: string): value is PickKind => Object.hasOwn(pickNames, value);

/** A rim is measured alone, while point, edge and face picks may form a mixed pair. */
export function appendPick(picks: Picks, pick: Pick): Picks {
  const [first] = picks;
  if (picks.length !== 1 || !first || first.kind === "rim" || pick.kind === "rim") return [pick];
  return [first, pick];
}

const units = { length: " mm", area: " mm²", angle: "°", distance: " mm" } as const;

export function measureValues(picks: Picks): readonly MeasureValue[] {
  const [first, second] = picks;
  if (first?.kind === "rim") return [{ label: "Diameter", text: `${first.diameterMm.toFixed(2)} mm` }];
  const features = first ? (second ? [first, second] : [first]) : [];
  const points = picks.every(({ kind }) => kind === "point");
  const labels = {
    length: "Length",
    area: "Area",
    distance: points ? "Point distance" : "Shortest distance",
    angle: picks[0]?.kind === "edge" ? "Edge angle" : "Plane angle",
  };
  return readFeatures(features).map(({ kind, value }) => ({
    label: labels[kind],
    text: `${value.toFixed(2)}${units[kind]}`,
  }));
}

const blue = [0.1, 0.63, 0.92] as const;

function mark(pick: Pick): Stroke {
  if (pick.kind === "point")
    return { points: new Float32Array([...pick.position, ...pick.position]), color: blue, width: 9 };
  const lines = pick.kind === "edge" ? [pick.ends] : pick.outline;
  return { points: new Float32Array(lines.flatMap(([a, b]) => [...a, ...b])), color: blue, width: 3 };
}

export function measureMarks(picks: Picks | undefined): Marks {
  return picks?.length ? { tints: [], strokes: picks.map(mark) } : NO_MARKS;
}

const misses = {
  point: "No model surface at that location. ",
  edge: "No visible mesh edge near that location. ",
  face: "No visible planar face at that location. ",
};
const targets = {
  point: "location on a visible model surface",
  edge: "visible mesh edge",
  face: "visible planar face",
};

function resultNote(picks: Picks, target: string, values: readonly MeasureValue[]) {
  const notes = ["Approximate — measured from mesh triangles."];
  if (picks.length === 2 && !values.some(({ label }) => label.endsWith("distance")))
    notes.push("Shortest distance is unavailable for these picks.");
  if (picks.length === 2 && picks.every(({ kind }) => kind === "point") && values.length === 1)
    notes.push("Plane angle is unavailable for these points.");
  notes.push(picks.length === 2 ? "Click to start a new pair." : `Click a ${target} to add a second pick.`);
  return notes.join(" ");
}

function rimNote(picks: Picks, miss: boolean) {
  if (miss) return "Diameter unavailable. Pick near a complete circular rim on a flat face.";
  if (!picks.length) return "Click the flat face near a circular rim.";
  return "Approximate — fitted to the complete mesh rim. Click near another rim to measure it.";
}

export function pickNote(picks: Picks, kind: PickKind, miss: boolean, values: readonly MeasureValue[]) {
  if (kind === "rim") return rimNote(picks, miss);
  const prefix = miss ? misses[kind] : "";
  const target = targets[kind];
  if (!values.length && picks.length < 2) {
    const which = kind !== "point" ? "a" : picks.length ? "a second" : "the first";
    return `${prefix}Click ${which} ${target}.`;
  }
  return prefix + resultNote(picks, target, values);
}
