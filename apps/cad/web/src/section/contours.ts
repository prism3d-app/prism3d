import type { Vector } from "@prism3d/shared/viewport";
import { type PlanePoint, SEAM_TOLERANCE_MM, type SectionFrame } from "./frame";

export interface ContourPoint {
  readonly world: Vector;
  readonly flat: PlanePoint;
}

interface WeldedPoint {
  readonly point: ContourPoint;
  readonly precise: PlanePoint;
}

const cellKey = (x: number, y: number) => `${x},${y}`;

/** Weld in plane coordinates so adjacent triangles can share an endpoint without sharing an index. */
class WeldedPoints {
  #origin: Vector | undefined;
  readonly #cells = new Map<string, WeldedPoint[]>();

  constructor(private readonly frame: SectionFrame) {}

  at(endpoint: Vector): ContourPoint | undefined {
    const snapped = this.frame.snap(endpoint);
    this.#origin ??= snapped;
    const origin = this.#origin;
    const precise = this.frame.flatten(snapped, origin);
    const [x, y] = precise;
    const column = Math.floor(x / SEAM_TOLERANCE_MM);
    const row = Math.floor(y / SEAM_TOLERANCE_MM);
    // Leave room for the neighbor cells, too.
    if (!Number.isSafeInteger(Math.abs(column) + 1) || !Number.isSafeInteger(Math.abs(row) + 1)) return undefined;

    const nearby = this.#nearby(column, row, precise);
    if (nearby) return nearby;
    const world: Vector = [Math.fround(snapped[0]), Math.fround(snapped[1]), Math.fround(snapped[2])];
    if (!world.every(Number.isFinite)) return undefined;

    // Validate and triangulate the positions that will actually go in the Float32 mesh.
    const point = { world, flat: this.frame.flatten(world, origin) };
    const key = cellKey(column, row);
    const cell = this.#cells.get(key) ?? [];
    cell.push({ point, precise });
    this.#cells.set(key, cell);
    return point;
  }

  #nearby(column: number, row: number, at: PlanePoint) {
    // A cell can only contain a few representatives: each new one is > tolerance from the others.
    for (let i = column - 1; i <= column + 1; i++) {
      for (let j = row - 1; j <= row + 1; j++) {
        const near = this.#inCell(i, j, at);
        if (near) return near;
      }
    }
    return undefined;
  }

  #inCell(column: number, row: number, [x, y]: PlanePoint) {
    return this.#cells
      .get(cellKey(column, row))
      ?.find(({ precise: [u, v] }) => (u - x) ** 2 + (v - y) ** 2 <= SEAM_TOLERANCE_MM ** 2)?.point;
  }
}

type Side = "negative" | "positive";

interface SectionEdge {
  readonly side: Side;
  count: number;
}

export class Contours {
  readonly #points: WeldedPoints;
  readonly #links = new Map<ContourPoint, ContourPoint[]>();
  readonly #planeEdges = new Map<ContourPoint, Map<ContourPoint, SectionEdge>>();

  constructor(frame: SectionFrame) {
    this.#points = new WeldedPoints(frame);
  }

  add(first: Vector, second: Vector, incidentSide?: Side) {
    const a = this.#points.at(first);
    const b = this.#points.at(second);
    if (!a || !b) return false;
    if (a === b) return true; // A triangle can collapse to a point within the weld tolerance.
    if (!incidentSide) return this.#link(a, b);

    // An entire triangle edge on the plane isn't necessarily a cut. Its two
    // incident triangles must come from different sides, not touch from one side.
    const fromA = this.#planeEdges.get(a);
    const edge = fromA?.get(b) ?? this.#planeEdges.get(b)?.get(a);
    if (edge) {
      if (edge.count !== 1) return false;
      edge.count++;
      return edge.side === incidentSide || this.#link(a, b);
    }
    const edges = fromA ?? new Map<ContourPoint, SectionEdge>();
    edges.set(b, { side: incidentSide, count: 1 });
    this.#planeEdges.set(a, edges);
    return true;
  }

  #link(a: ContourPoint, b: ContourPoint) {
    const left = this.#links.get(a) ?? [];
    const right = this.#links.get(b) ?? [];
    if (left.length >= 2 || right.length >= 2 || left.includes(b)) return false;
    left.push(b);
    right.push(a);
    this.#links.set(a, left);
    this.#links.set(b, right);
    return true;
  }

  loops() {
    const visited = new Set<ContourPoint>();
    const loops: ContourPoint[][] = [];
    for (const start of this.#links.keys()) {
      if (visited.has(start)) continue;
      const loop = this.#walk(start, visited);
      if (!loop || loop.length < 3) return undefined;
      loops.push(loop);
    }
    return loops;
  }

  #walk(start: ContourPoint, visited: Set<ContourPoint>) {
    const loop: ContourPoint[] = [];
    let previous: ContourPoint | undefined;
    let current = start;
    while (!visited.has(current)) {
      const [a, b] = this.#links.get(current) ?? [];
      if (!a || !b) return undefined;
      loop.push(current);
      visited.add(current);
      [previous, current] = [current, a === previous ? b : a];
    }
    return current === start ? loop : undefined;
  }
}
