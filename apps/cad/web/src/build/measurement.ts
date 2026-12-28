import { isBodyId, isList, isRecord, oneOf, readShape } from "@prism3d/shared/cad/shape";
import type { Body, Engine, MeasurePart, Topology } from "../engine/engine";

/** A part of the shown topology, not a saved reference or an engine handle. */
export interface ViewPart {
  readonly body: string;
  readonly kind: "face" | "edge" | "corner";
  readonly index: number;
}

export interface Measurement {
  readonly kind: "length" | "distance";
  readonly mm: number;
}

const topologyList = { face: "faces", edge: "edges", corner: "corners" } as const;
const partShape = {
  body: isBodyId,
  kind: oneOf("face", "edge", "corner"),
  index: (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
};

function measured(kind: Measurement["kind"], mm: unknown): Measurement | undefined {
  return typeof mm === "number" && Number.isFinite(mm) && mm >= 0 ? { kind, mm } : undefined;
}

export function readMeasurement(value: unknown): Measurement | undefined {
  if (!isRecord(value)) return undefined;
  const { kind, mm } = value;
  return kind === "length" || kind === "distance" ? measured(kind, mm) : undefined;
}

function resolvePart(
  pick: unknown,
  bodies: ReadonlyMap<string, Body>,
  topologyOf: (body: Body) => Topology,
): MeasurePart | undefined {
  const read = readShape(pick, partShape);
  if (!read.ok) return undefined;
  const { body: id, kind, index } = read.value;
  const body = bodies.get(id);
  return body && topologyOf(body)[topologyList[kind]][index] !== undefined ? { body, kind, index } : undefined;
}

function distance(engine: Engine, first: MeasurePart, second: MeasurePart | undefined) {
  if (!second || (first.body === second.body && first.kind === second.kind && first.index === second.index))
    return undefined;
  return measured("distance", engine.shortestDistance(first, second));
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
  if (picks.length === 1)
    return first.kind === "edge" ? measured("length", engine.edgeLength(first.body, first.index)) : undefined;
  return distance(engine, first, resolvePart(picks[1], bodies, topologyOf));
}
