import type { BuildItem, PlacedPart } from "@prism3d/shared/three-mf";
import type { Assignment } from "./assignments";
import type { Bed, Point } from "./settings";

export interface Plate extends Assignment {
  /** Scene offset in mm. Subtract it to draw the plate; never rewrite the source matrix. */
  readonly origin: Point | null;
  readonly outside: readonly number[];
}

// Bambu/Orca projects place beds in a shared coordinate system. A cell includes a 20% gap.
const CELL_SIZE = 1.2;
const FIRST: Point = [0, 0];
// Allow for the float32 surface representation at an edge, not a visually appreciable overhang.
const EDGE_MM = 0.001;

function rectangle(bed: Bed) {
  const xs = bed.map(([x]) => x);
  const ys = bed.map(([, y]) => y);
  const left = Math.min(...xs);
  const bottom = Math.min(...ys);
  const right = Math.max(...xs);
  const top = Math.max(...ys);
  const corners = new Set(bed.map(([x, y]) => `${x},${y}`));
  const regular = corners.size === 4 && new Set(xs).size === 2 && new Set(ys).size === 2;
  return { left, right, bottom, top, regular };
}

type Bounds = ReturnType<typeof rectangle>;

function fits(part: PlacedPart, bed: Bounds, [x, y]: Point) {
  const { lower, upper } = part.bounds;
  return (
    (lower[0] ?? 0) >= bed.left + x - EDGE_MM &&
    (lower[1] ?? 0) >= bed.bottom + y - EDGE_MM &&
    (upper[0] ?? 0) <= bed.right + x + EDGE_MM &&
    (upper[1] ?? 0) <= bed.top + y + EDGE_MM
  );
}

function outside(items: readonly BuildItem[], bed: Bounds, origin: Point) {
  return items.filter((item) => item.parts.some((part) => !fits(part, bed, origin))).map((item) => item.index);
}

function cell(index: number, columns: number, bed: Bounds): Point {
  return [
    (index % columns) * (bed.right - bed.left) * CELL_SIZE,
    -Math.floor(index / columns) * (bed.top - bed.bottom) * CELL_SIZE || 0,
  ];
}

function locate(plate: Assignment, index: number, columns: number, bed: Bounds | null): Plate {
  if (!bed) return { ...plate, origin: index === 0 ? FIRST : null, outside: [] };
  const offset = cell(index, columns, bed);
  const off = outside(plate.items, bed, offset);
  return { ...plate, origin: off.length ? null : offset, outside: off };
}

export function singlePlate(items: readonly BuildItem[], bed: Bed | null, number = 1): Plate {
  const bounds = bed && rectangle(bed);
  const off = bounds ? outside(items, bounds, FIRST) : [];
  return { number, name: null, items, settings: new Map(), origin: off.length ? null : FIRST, outside: off };
}

export function locatePlates(plates: readonly Assignment[], shape: Bed | null) {
  const bed = shape && rectangle(shape);
  const project = (columns: number) => plates.map((plate, i) => locate(plate, i, columns, bed?.regular ? bed : null));
  const size = Math.sqrt(plates.length);
  const primary = project(Math.round(size));
  if (Math.round(size) === Math.ceil(size)) return primary;
  // Different writers wrap their last row differently. Validate *one grid* against the whole build;
  // never mix grids by moving individual objects onto whichever plate is nearest.
  const alternate = project(Math.ceil(size));
  const score = (layout: Plate[]) => layout.filter(({ origin, items }) => origin && items.length).length;
  if (score(primary) > score(alternate)) return primary;
  if (score(alternate) > score(primary)) return alternate;
  return primary.map((plate, i) => {
    const other = alternate[i]?.origin;
    if (plate.origin && other && plate.origin.toString() === other.toString()) return plate;
    return { ...plate, origin: null };
  });
}
