import { isBodyId, isList, isRecord, oneOf, optional, readShape } from "@prism3d/shared/cad/shape";
import type { Body, Engine, MeasurePart, Point, Topology } from "../engine/engine";

/** A part of the shown topology, not a saved reference or an engine handle. */
export interface ViewPart {
  readonly body: string;
  readonly kind: "body" | MeasurePart["kind"];
  readonly index: number;
}

export type Measurement =
  | { readonly kind: "body"; readonly sizeMm: Point; readonly volumeMm3: number }
  | { readonly kind: "face"; readonly areaMm2: number; readonly radiusMm?: number | undefined }
  | { readonly kind: "length"; readonly mm: number; readonly radiusMm?: number | undefined }
  | { readonly kind: "distance"; readonly mm: number; readonly degrees?: number | undefined };

const topologyList = { face: "faces", edge: "edges", corner: "corners" } as const;
const nonnegative = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const angle = (value: unknown): value is number => nonnegative(value) && value <= 90;
const size = (value: unknown): value is Point =>
  isList(value) && value.length === 3 && nonnegative(value[0]) && nonnegative(value[1]) && nonnegative(value[2]);

const measurements = {
  body: { kind: oneOf("body"), sizeMm: size, volumeMm3: nonnegative },
  face: { kind: oneOf("face"), areaMm2: nonnegative, radiusMm: optional(nonnegative) },
  length: { kind: oneOf("length"), mm: nonnegative, radiusMm: optional(nonnegative) },
  distance: { kind: oneOf("distance"), mm: nonnegative, degrees: optional(angle) },
};
const measureKind = oneOf("body", "face", "length", "distance");
const partShape = {
  body: isBodyId,
  kind: oneOf("face", "edge", "corner", "body"),
  index: (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
};

export function readMeasurement(value: unknown): Measurement | undefined {
  if (!isRecord(value)) return undefined;
  const { kind } = value;
  if (!measureKind(kind)) return undefined;
  const read = readShape(value, measurements[kind]);
  return read.ok ? read.value : undefined;
}

type Resolved = MeasurePart | { readonly body: Body; readonly kind: "body"; readonly index: 0 };

function resolvePart(
  pick: unknown,
  bodies: ReadonlyMap<string, Body>,
  topologyOf: (body: Body) => Topology,
): Resolved | undefined {
  const read = readShape(pick, partShape);
  if (!read.ok) return undefined;
  const { body: id, kind, index } = read.value;
  const body = bodies.get(id);
  if (!body) return undefined;
  if (kind === "body") return index === 0 ? { body, kind, index } : undefined;
  return topologyOf(body)[topologyList[kind]][index] === undefined ? undefined : { body, kind, index };
}

function single(engine: Engine, part: Resolved) {
  switch (part.kind) {
    case "body":
      return { kind: "body", sizeMm: engine.bodySize(part.body), volumeMm3: engine.volume(part.body) };
    case "face":
      return { kind: "face", areaMm2: engine.faceArea(part), radiusMm: engine.radius(part) };
    case "edge":
      return { kind: "length", mm: engine.edgeLength(part.body, part.index), radiusMm: engine.radius(part) };
    case "corner":
      return undefined;
  }
}

const samePart = (a: Resolved, b: Resolved) => a.body === b.body && a.kind === b.kind && a.index === b.index;

function distance(engine: Engine, first: Resolved, second: Resolved | undefined) {
  if (!second || first.kind === "body" || second.kind === "body" || samePart(first, second)) return undefined;
  return {
    kind: "distance",
    mm: engine.shortestDistance(first, second),
    degrees: engine.angle(first, second),
  };
}

/** Only the exact solids of the published view can answer; the drawing is never measured. */
export function measure(
  engine: Engine,
  bodies: ReadonlyMap<string, Body>,
  topologyOf: (body: Body) => Topology,
  picks: unknown,
): Measurement | undefined {
  if (!isList(picks) || picks.length < 1 || picks.length > 2) return undefined;
  const first = resolvePart(picks[0], bodies, topologyOf);
  if (!first) return undefined;
  const result =
    picks.length === 1 ? single(engine, first) : distance(engine, first, resolvePart(picks[1], bodies, topologyOf));
  return readMeasurement(result);
}
