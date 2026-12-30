import { type Block, only, POSITION_UNKNOWN, type Words } from "./block";
import { TOOLPATH_AXIS_MM, type ToolpathFailure } from "./format";

const AXES = ["X", "Y", "Z"] as const;
type Position = readonly [number | null, number | null, number | null];
type Point = readonly [number, number, number];
export type Segment = readonly [Point, Point];
type Deposition = Segment | ToolpathFailure | undefined;
const gap = { kind: "gap" } as const;
type Move = Deposition | typeof gap | { readonly kind: "travel"; readonly segment: Segment };
type Mode = "absolute" | "relative";

// Keeps path math and Float32 precision useful, including for cumulative relative offsets.
const MAX_E_MM = 10_000_000;
const EPSILON_MM = 0.000001;

const ancillary = new Map([
  ["G4", "PS"],
  ["M73", "PRQS"],
  ["M104", "ST"],
  ["M105", "T"],
  ["M106", "PS"],
  ["M107", "P"],
  ["M109", "RST"],
  ["M140", "S"],
  ["M190", "RS"],
  ["M400", ""],
]);

function known(point: Position): point is Point {
  return point[0] !== null && point[1] !== null && point[2] !== null;
}

function axis(before: number | null, word: number | undefined, mode: Mode) {
  if (word === undefined) return before;
  if (mode === "absolute") return word;
  return before === null ? null : before + word;
}

function deposited(from: Position, to: Position, delta: number, debt: number): Deposition {
  if (delta <= debt + EPSILON_MM) return;
  if (!known(from) || !known(to)) return "toolpath-unsupported";
  const [x, y, z] = from;
  const [dx, dy, dz] = [to[0] - x, to[1] - y, to[2] - z];
  if (dx === 0 && dy === 0 && dz === 0) return; // Stationary prime.
  if (Math.abs(dz) > EPSILON_MM) return "toolpath-unsupported";
  const t = debt / delta;
  return [[x + dx * t, y + dy * t, to[2]], to];
}

function samePosition(from: Position, to: Position) {
  return from[0] === to[0] && from[1] === to[1] && from[2] === to[2];
}

function travel(from: Position, to: Position): Move {
  if (samePosition(from, to)) return;
  if (!known(from) || !known(to) || from[2] !== to[2]) return gap;
  return { kind: "travel", segment: [from, to] };
}

/** Numeric state for a drawing, not a device interpreter. */
export class Motion {
  #xyz: Position = [null, null, null];
  #coordinates: Mode | undefined;
  #extrusion: Mode | undefined;
  #e: number | null = null;
  #debt = 0;

  #destination(words: Words): Position | ToolpathFailure {
    const mode = this.#coordinates;
    if (!mode) return "toolpath-unsupported";
    const feed = words.get("F");
    if (feed !== undefined && feed <= 0) return "toolpath-invalid";
    const [x, y, z] = AXES;
    const from = this.#xyz;
    const to: Position = [
      axis(from[0], words.get(x), mode),
      axis(from[1], words.get(y), mode),
      axis(from[2], words.get(z), mode),
    ];
    if (AXES.some((letter) => Math.abs(words.get(letter) ?? 0) > TOOLPATH_AXIS_MM)) return "toolpath-invalid";
    if (to.some((value) => Math.abs(value ?? 0) > TOOLPATH_AXIS_MM)) return "toolpath-invalid";
    return to;
  }

  #drawExtrusion(e: number, from: Position, to: Position): Deposition {
    if (!this.#extrusion || (this.#extrusion === "absolute" && this.#e === null)) return "toolpath-unsupported";
    const next = axis(this.#e, e, this.#extrusion);
    const delta = this.#extrusion === "relative" ? e : e - (this.#e ?? 0);
    if (Math.max(Math.abs(e), Math.abs(next ?? 0), Math.abs(delta)) > MAX_E_MM) return "toolpath-invalid";
    this.#e = next;
    const debt = this.#debt;
    this.#debt = Math.max(0, debt - delta);
    if (this.#debt > MAX_E_MM) return "toolpath-invalid";
    return deposited(from, to, delta, debt);
  }

  #advance(words: Words): Move {
    const from = this.#xyz;
    const to = this.#destination(words);
    if (typeof to === "string") return to;
    this.#xyz = to;
    const e = words.get("E");
    if (e === undefined) return travel(from, to);
    return this.#drawExtrusion(e, from, to) ?? (samePosition(from, to) ? undefined : gap);
  }

  #resetExtrusion(words: Words): Move {
    const value = words.get("E");
    if (value === undefined || !only(words, "E")) return "toolpath-unsupported";
    if (Math.abs(value) > MAX_E_MM) return "toolpath-invalid";
    this.#e = value;
    return;
  }

  #losePosition(words: Words): Move {
    if (!only(words, "XYZ")) return "toolpath-unsupported";
    // Even homing one axis may jog others, e.g. to reach a safe probe point.
    this.#xyz = [null, null, null];
    return gap;
  }

  #mode(code: string, words: Words): Move {
    if (words.size) return "toolpath-unsupported";
    if (code === "M82" || code === "M83") this.#extrusion = code === "M82" ? "absolute" : "relative";
    else {
      this.#coordinates = code === "G90" ? "absolute" : "relative";
      // Common firmwares disagree on whether a coordinate mode change clears M82/M83.
      this.#extrusion = undefined;
    }
    return;
  }

  accept({ code, words }: Block): Move {
    if (POSITION_UNKNOWN.has(code)) return this.#losePosition(words);
    switch (code) {
      case "G0":
      case "G1":
        return only(words, code === "G0" ? "XYZF" : "XYZEF") ? this.#advance(words) : "toolpath-unsupported";
      case "G92":
        return this.#resetExtrusion(words);
      case "G90":
      case "G91":
      case "M82":
      case "M83":
        return this.#mode(code, words);
      default: {
        const allowed = code === "G21" ? "" : ancillary.get(code);
        return allowed !== undefined && only(words, allowed) ? undefined : "toolpath-unsupported";
      }
    }
  }
}
