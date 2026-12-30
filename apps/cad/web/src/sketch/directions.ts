import type { Line } from "./solve-lines";

// Compare in degrees, independently of the length of the lines.
const ANGLE_TOLERANCE = 1e-9;
// Bound retries when cycles in a hostile drawing require exploring many turns.
const MAX_DIRECTION_TRIALS = 4096;
const separation = (a: number, b: number) => {
  const difference = Math.abs((a - b) % 360);
  return Math.min(difference, 360 - difference);
};

export function parallel(a: number, b: number) {
  const angle = separation(a, b);
  return Math.min(angle, 180 - angle) <= ANGLE_TOLERANCE;
}

type Turn = number | "parallel";
interface Link {
  readonly other: Line;
  readonly turn: Turn;
}

function matches(angle: number, { other, turn }: Link) {
  return turn === "parallel"
    ? parallel(angle, other.angle)
    : Math.abs(separation(angle, other.angle) - turn) <= ANGLE_TOLERANCE;
}

function choices(line: Line, { other, turn }: Link) {
  const start = other.angle;
  const options = turn === "parallel" ? [start, start + 180] : [start + turn, start - turn];
  return options.sort((a, b) => separation(a, line.angle) - separation(b, line.angle));
}

interface Move {
  readonly line: Line;
  readonly known: readonly Link[];
}

/** Fixed directions are roots, not suggestions to overwrite during propagation. */
function orderedMoves(group: readonly Line[], links: ReadonlyMap<Line, Link[]>) {
  const fixed = group.filter((line) => line.fixedAngle);
  return orderedFrom(fixed.length ? fixed : group.slice(0, 1), links);
}

function orderedFrom(roots: Iterable<Line>, links: ReadonlyMap<Line, Link[]>) {
  const placed = new Set(roots);
  const moves: Move[] = [];
  for (const line of placed) {
    for (const link of links.get(line) ?? []) {
      if (placed.has(link.other)) continue;
      const known = links.get(link.other)?.filter(({ other }) => placed.has(other)) ?? [];
      moves.push({ line: link.other, known });
      placed.add(link.other);
    }
  }
  return moves;
}

/** A second anchor or cycle may require the other turn. Recursion is bounded by the segment limit. */
function orient(moves: readonly Move[], index = 0, budget = { remaining: MAX_DIRECTION_TRIALS }): boolean {
  const move = moves[index];
  if (!move) return true;
  const { line, known } = move;
  const [reference] = known;
  if (!reference || --budget.remaining < 0) return false;
  const seed = line.angle;
  const options = choices(line, reference).filter((angle) => known.every((link) => matches(angle, link)));
  for (const angle of options) {
    line.angle = angle % 360;
    if (orient(moves, index + 1, budget)) return true;
  }
  line.angle = seed;
  return false;
}

export class Directions {
  readonly #links = new Map<Line, Link[]>();

  /** A relative angle only fixes direction if its connected group has an absolute direction. */
  allFixed(lines: Iterable<Line>) {
    const seen = new Set<Line>();
    for (const line of lines) {
      if (!seen.has(line) && !this.#group(line, seen).some((member) => member.fixedAngle)) return false;
    }
    return true;
  }

  link(a: Line, b: Line, turn: Turn) {
    this.#links.set(a, [...(this.#links.get(a) ?? []), { other: b, turn }]);
    this.#links.set(b, [...(this.#links.get(b) ?? []), { other: a, turn }]);
  }

  #group(start: Line, seen: Set<Line>) {
    const group = new Set([start]);
    for (const line of group) {
      seen.add(line);
      for (const { other } of this.#links.get(line) ?? []) group.add(other);
    }
    return [...group].sort((a, b) => a.at - b.at);
  }

  solve() {
    const seen = new Set<Line>();
    for (const start of this.#links.keys()) {
      if (seen.has(start)) continue;
      const group = this.#group(start, seen);
      if (!orient(orderedMoves(group, this.#links))) return false;
    }
    // This also checks links directly between two driving directions.
    for (const [line, links] of this.#links) {
      if (!links.every((link) => matches(line.angle, link))) return false;
    }
    return true;
  }
}
