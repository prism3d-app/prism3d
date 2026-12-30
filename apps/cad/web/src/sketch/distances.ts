import { radialPoint } from "../engine/arc";
import { SAME } from "../engine/outline";
import { parallel } from "./directions";
import type { Line, Size } from "./solve-lines";

export interface Distance {
  readonly first: Line;
  readonly second: Line;
  readonly distance: number;
}

interface Gap {
  readonly projections: ReadonlyMap<Size, number>;
  readonly target: number;
}

function separation(projections: ReadonlyMap<Size, number>) {
  let gap = 0;
  for (const [size, projection] of projections) gap += size.value * projection;
  return gap;
}

/** A signed gap is the sum of intervening displacements along the first line's normal. */
function gapOf({ first, second, distance }: Distance, lines: ReadonlyMap<number, Line>): Gap | undefined {
  if (!parallel(first.angle, second.angle)) return undefined;
  const projections = new Map<Size, number>();
  for (let at = first.at + 1; at < second.at; at++) {
    const line = lines.get(at);
    if (!line) return undefined;
    const [, sine] = radialPoint([0, 0], 1, line.angle - first.angle);
    projections.set(line.size, (projections.get(line.size) ?? 0) + sine);
  }
  const gap = separation(projections);
  if (!Number.isFinite(gap) || Math.abs(gap) <= SAME) return undefined;
  return { projections, target: Math.sign(gap) * distance };
}

// Do not amplify roundoff into a huge length along a nearly parallel connector.
const MIN_PROJECTION = 1e-10;

/** Substitute earlier adjustments so a new gap cannot undo a previous one. */
function reduce(gap: Gap, pivots: ReadonlyMap<Size, Gap>) {
  const projections = new Map(gap.projections);
  let target = gap.target;
  for (const [size, prior] of pivots) {
    const factor = projections.get(size);
    if (!factor) continue;
    projections.delete(size);
    target -= factor * prior.target;
    for (const [other, coefficient] of prior.projections)
      projections.set(other, (projections.get(other) ?? 0) - factor * coefficient);
  }
  return { projections, target };
}

function choosePivot(gap: Gap, pivots: Map<Size, Gap>) {
  const { projections, target } = reduce(gap, pivots);
  const change = target - separation(projections);
  const free = [...projections].filter(([size, amount]) => !size.fixed && Math.abs(amount) >= MIN_PROJECTION);
  // Prefer the smallest change of length that leaves a usable line.
  free.sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  const choice = free.find(([size, amount]) => size.value + change / amount > SAME) ?? free[0];
  if (!choice) return Math.abs(change) <= SAME;
  const [size, scale] = choice;
  projections.delete(size);
  for (const [other, amount] of projections) projections.set(other, amount / scale);
  pivots.set(size, { projections, target: target / scale });
  return true;
}

function solveGaps(gaps: Gap[]) {
  const pivots = new Map<Size, Gap>();
  gaps.sort((a, b) => a.projections.size - b.projections.size);
  for (const gap of gaps) {
    if (!choosePivot(gap, pivots)) return undefined;
  }
  for (const [size, { target, projections }] of [...pivots].reverse()) {
    size.value = target - separation(projections);
    if (!Number.isFinite(size.value) || size.value <= SAME) return undefined;
  }
  if (!gaps.every(({ target, projections }) => Math.abs(target - separation(projections)) <= SAME)) return undefined;
  return pivots.size;
}

/** Number of independent lengths fixed by the gaps, or undefined for an impossible system. */
export function solveDistances(distances: readonly Distance[], lines: Iterable<Line>) {
  if (!distances.length) return 0;
  const byIndex = new Map(Array.from(lines, (line) => [line.at, line]));
  const gaps = distances.map((distance) => gapOf(distance, byIndex));
  return gaps.every((gap) => gap !== undefined) ? solveGaps(gaps) : undefined;
}
