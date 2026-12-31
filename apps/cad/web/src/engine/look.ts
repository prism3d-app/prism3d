import type { OcctKernel, ShapeHandle, Vec3 } from "occt-wasm";
import type { EdgeLines, FaceForm, FlatFace } from "./engine";
import { point } from "./parts";

/** Two edges run on into each other when they turn less than about a degree. */
const STRAIGHT_ON = -Math.cos(Math.PI / 180);
/** A hole goes all the way round, give or take what the kernel rounds off. */
const ALL_ROUND = 2 * Math.PI - 1e-6;

const dot = (a: Vec3, b: Vec3) => a.x * b.x + a.y * b.y + a.z * b.z;
const minus = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const reversed = ({ x, y, z }: Vec3): Vec3 => ({ x: -x, y: -y, z: -z });

export function flatFaceOf(kernel: OcctKernel, face: ShapeHandle | undefined): FlatFace | undefined {
  // Avoid copying data from a possibly large nonplanar surface.
  if (face === undefined || kernel.surfaceType(face) !== "plane") return undefined;
  const surface = kernel.surfaceData(face);
  if (surface.kind !== "plane") return undefined;
  // This normal is constant even outside the trim, and accounts for the face's orientation.
  return { point: point(surface.location), normal: point(kernel.surfaceNormal(face, 0, 0)) };
}

export function formOf(kernel: OcctKernel, face: ShapeHandle): FaceForm {
  const kind = kernel.surfaceType(face);
  if (kind !== "plane" && kind !== "cylinder") return { kind: "curved" };
  const { uMin, uMax, vMin, vMax } = kernel.uvBounds(face);
  const middle = [(uMin + uMax) / 2, (vMin + vMax) / 2] as const;
  const normal = kernel.surfaceNormal(face, ...middle);
  // Adding 0 turns -0 into 0.
  if (kind === "plane") return { kind: "flat", normal: [normal.x + 0, normal.y + 0, normal.z + 0] };
  const surface = kernel.surfaceData(face);
  // The wall of a hole looks toward its own axis.
  const isInward =
    surface.kind === "cylinder" && dot(normal, minus(kernel.pointOnSurface(face, ...middle), surface.location)) < 0;
  return { kind: isInward && uMax - uMin > ALL_ROUND ? "hole" : "round" };
}

/** The kernel's lines through many points each, taken apart. `places` are the edges in the topology. */
export function linesOf(kernel: OcctKernel, shape: ShapeHandle, places: readonly number[]) {
  const { points, edgeGroups, edgeGroupsIndexed } = kernel.wireframe(shape, { source: "triangulation" });
  const groups = new Map([...edgeGroupsIndexed].map((place, group) => [place, group]));
  const all: number[] = [];
  const edges = places.map((place): EdgeLines["edges"][number] => {
    const first = all.length / 6;
    const group = groups.get(place);
    if (group === undefined) return { first, count: 0 };
    // The kernel counts numbers here, and not points.
    const [from = 0, length = 0] = edgeGroups.subarray(group * 3);
    for (let at = from; at + 6 <= from + length; at += 3) all.push(...points.subarray(at, at + 6));
    return { first, count: all.length / 6 - first };
  });
  return { points: new Float32Array(all), edges };
}

/** Which way an edge leaves each of its ends. */
function endsOf(kernel: OcctKernel, edge: ShapeHandle) {
  const { first, last } = kernel.curveParameters(edge);
  return [
    { at: kernel.curvePointAtParam(edge, first), way: kernel.curveTangent(edge, first) },
    { at: kernel.curvePointAtParam(edge, last), way: reversed(kernel.curveTangent(edge, last)) },
  ];
}

const CLOSE = 1e-4;
const isClose = (a: Vec3, b: Vec3) => dot(minus(a, b), minus(a, b)) < CLOSE * CLOSE;

/** `edgesAt` are the edges that meet at each point, by their place in the kernel's list. */
export function smoothEdges(
  kernel: OcctKernel,
  edgesAt: readonly (readonly number[])[],
  edges: readonly ShapeHandle[],
  places: readonly number[],
): number[][] {
  const ends = places.map((place) => endsOf(kernel, edges[place] as ShapeHandle));
  const numbers = new Map(places.map((place, edge) => [place, edge]));
  const smooth = places.map(() => new Set<number>());
  for (const met of edgesAt) {
    const here = met.flatMap((place) => numbers.get(place) ?? []);
    const pairs = here.flatMap((edge) => here.map((other) => [edge, other] as const));
    for (const [edge, other] of pairs) if (edge !== other && runsOn(ends[edge], ends[other])) smooth[edge]?.add(other);
  }
  return smooth.map((others) => [...others]);
}

type Ends = ReturnType<typeof endsOf>;

const runsOn = (one: Ends = [], other: Ends = []) =>
  one.some((from) => other.some((to) => isClose(from.at, to.at) && dot(from.way, to.way) < STRAIGHT_ON));
