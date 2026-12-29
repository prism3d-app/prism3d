import type { FaceName } from "../design/names";
import { type Hint, MAX_NAMES, type PartReference } from "../design/references";
import type { Point, Topology } from "./engine";

/** A face, edge or corner of one of the bodies. */
export interface Part {
  readonly body: number;
  readonly index: number;
}

export type Found =
  | { readonly ok: true; readonly part: Part }
  /** Gone, or there are several and nothing safe to tell them apart. The person picks again. */
  | { readonly ok: false; readonly reason: "missing" | "ambiguous" };

/** A part with the faces it belongs to and those it touches, by name. */
interface Candidate extends Part {
  readonly own: readonly (readonly FaceName[])[];
  /** Worked out only when asked, because most parts are ruled out by name. */
  readonly near: () => ReadonlySet<FaceName>;
  readonly centre: Point;
}

type Kind = PartReference["kind"];

/** Places closer than this are the same, in millimetres. */
const SAME = 1e-4;

function touching({ edges, corners }: Topology, kind: Kind, index: number): readonly number[] {
  if (kind === "corner") return [];
  if (kind === "edge") return (edges[index]?.corners ?? []).flatMap((corner) => corners[corner]?.faces ?? []);
  return edges.filter(({ faces }) => faces.includes(index)).flatMap(({ faces }) => faces);
}

function partsOf(topology: Topology, body: number, kind: Kind): Candidate[] {
  const names = (face: number) => topology.faces[face]?.names ?? [];
  const lists = { face: topology.faces, edge: topology.edges, corner: topology.corners };
  return lists[kind].map((part, index) => {
    const own = "faces" in part ? part.faces : [index];
    const near = () => {
      const others = touching(topology, kind, index).filter((face) => !own.includes(face));
      return new Set(others.flatMap(names));
    };
    return { body, index, own: own.map(names), near, centre: part.centre };
  });
}

const namesIn = (reference: PartReference) => (reference.kind === "face" ? [reference.face] : reference.faces);

/** It belongs to a different face for each name, so an edge between two pieces of one face needs both. */
function belongsTo({ own }: Candidate, names: readonly FaceName[]) {
  return (
    names.length > 0 &&
    own.every((face) => face.length > 0) &&
    names.every(
      (name) => own.filter((face) => face.includes(name)).length >= names.filter((other) => other === name).length,
    )
  );
}

const candidatesIn = (bodies: readonly Topology[], kind: Kind, names: readonly FaceName[]) =>
  bodies.flatMap((topology, body) => partsOf(topology, body, kind)).filter((part) => belongsTo(part, names));

/** How many there are, and how many come before this one along each axis. */
function placeOf({ centre }: Candidate, all: readonly Candidate[]) {
  return [
    all.length,
    ...centre.map((at, axis) => all.filter((other) => (other.centre[axis] ?? at) < at - SAME).length),
  ];
}

const samePlace = (a: readonly number[], b: readonly number[]) => a.every((count, at) => count === b[at]);

/**
 * It touches at least one of the faces, and every one that is still there. A piece that touches only some of them could
 * be the other piece, so it does not count.
 */
function touchesAll({ near }: Candidate, names: readonly FaceName[], bodies: readonly Topology[]) {
  const left = names.filter((name) => bodies.some(({ faces }) => faces.some((face) => face.names.includes(name))));
  const touched = near();
  return left.length > 0 && left.every((name) => touched.has(name));
}

function fitting(all: readonly Candidate[], { near, place }: Hint, bodies: readonly Topology[]) {
  if (near) return all.filter((part) => touchesAll(part, near, bodies));
  return place ? all.filter((part) => samePlace(placeOf(part, all), place)) : all;
}

/** Find what a reference points at. It is never the nearest match: anything uncertain is refused. */
export function find(bodies: readonly Topology[], reference: PartReference): Found {
  const all = candidatesIn(bodies, reference.kind, namesIn(reference));
  const [part, ...others] = fitting(all, reference, bodies);
  if (!part) return { ok: false, reason: all.length > 1 ? "ambiguous" : "missing" };
  return others.length
    ? { ok: false, reason: "ambiguous" }
    : { ok: true, part: { body: part.body, index: part.index } };
}

function hintFor(part: Candidate, all: readonly Candidate[]): Hint {
  const others = all.filter((other) => other !== part).map((other) => other.near());
  if (!others.length) return {};
  const near = [...part.near()].filter((name) => others.every((other) => !other.has(name))).sort();
  return near.length ? { near: near.slice(0, MAX_NAMES) } : { place: placeOf(part, all) };
}

function withHint(kind: Kind, names: readonly FaceName[], hint: Hint): PartReference {
  const [face = ""] = names;
  return kind === "face" ? { kind, face, ...hint } : { kind, faces: names, ...hint };
}

function stableNames(part: Candidate) {
  // An edge or corner partly bounded by unnamed import faces isn't a persistent pick either.
  if (!part.own.length || part.own.length > MAX_NAMES || part.own.some((face) => !face.length)) return undefined;
  // Engines may list the names of a merged face in any order.
  return part.own.flatMap((face) => face.toSorted()[0] ?? []).sort();
}

function samePart(found: Found, { body, index }: Part): boolean {
  return found.ok && found.part.body === body && found.part.index === index;
}

/** What to save when a person picks a part, or undefined when it could not be told from another one later. */
export function referenceTo(bodies: readonly Topology[], kind: Kind, pick: Part): PartReference | undefined {
  const { body, index } = pick;
  const topology = bodies[body];
  const part = topology && partsOf(topology, body, kind)[index];
  if (!part) return undefined;
  const names = stableNames(part);
  if (!names) return undefined;
  const all = candidatesIn(bodies, kind, names);
  const picked = all.find((other) => other.body === body && other.index === index);
  if (!picked) return undefined;
  const reference = withHint(kind, names, hintFor(picked, all));
  const found = find(bodies, reference);
  return samePart(found, pick) ? reference : undefined;
}
